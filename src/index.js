import express from 'express';
import { MatrixServer } from './matrix.js';
import { createMatrixMessage, createSummaryMessage, createSilencesMessage, getPositionFromReactionKey } from './messages.js';
import { checkMentionMessages, checkSchedule, getAlertSeverityFilterFunction, getAlertValue, formatTime } from './util.js';
import { 
    initDB, 
    getAllActiveAlerts, 
    getActiveAlert, 
    hasActiveAlert, 
    setActiveAlert, 
    deleteActiveAlert, 
    getAlertIdsFromEvent,
    getAlertIdFromEventPosition,
    hasMessageMap, 
    setMessageMap,
    deleteMessageMapByAlertId,
    deleteAllMessageMaps,
    getBotState,
    setBotState,
    deleteBotState} from './db.js';
import { config, reloadConfig } from './config.js';
import { sendGrafanaSilence, fetchGrafanaSilences, fetchSilencedAlerts, fetchSilencedAlertFingerprints } from './grafana.js';
import { setupSubscriptions, notifySubscribers, isAllowedUser } from './subscriptions.js';

const app = express();

initDB();

if (!config.MATRIX_ACCESS_TOKEN || !config.MATRIX_ROOM_ID || !config.MATRIX_HOMESERVER_URL) {
    throw new Error("MATRIX_ACCESS_TOKEN or MATRIX_ROOM_ID or MATRIX_HOMESERVER_URL is not defined in environment variables or config file");
}


app.use(express.json());

app.use((req, _res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
    next();
});

const matrix = new MatrixServer(config.MATRIX_HOMESERVER_URL, config.MATRIX_ROOM_ID, config.MATRIX_ACCESS_TOKEN);
setupSubscriptions(matrix);

// Drop stored state for alerts that were silenced outside the bot (e.g. in the Grafana UI).
// Grafana sends no webhook for silenced alerts, so without this they would linger in the DB.
// Alerts silenced via the mute reaction are dropped in createGrafanaSilence regardless; Grafana's
// list includes them too, but they are already gone from the DB by then.
// Off by default; enable with PRUNE_SILENCED_ALERTS=true.
const pruneSilencedAlerts = async () => {
    if (!config.PRUNE_SILENCED_ALERTS) return;

    const silenced = await fetchSilencedAlertFingerprints();
    if (!silenced) return;

    for (const alert of getAllActiveAlerts()) {
        if (silenced.has(alert.fingerprint)) {
            console.log(`Alert silenced in Grafana, dropping state: ${alert.fingerprint} (${alert.labels?.alertname})`);
            deleteActiveAlert(alert.fingerprint);
            deleteMessageMapByAlertId(alert.fingerprint);
        }
    }
};

const sendSummary = async (severity, enforceSending = false) => {
    const severityFilter = getAlertSeverityFilterFunction(severity);
    const alertsForSeverity = getAllActiveAlerts().filter(severityFilter);

    if (config.SUMMARY_SCHEDULE_SKIP_EMPTY && alertsForSeverity.length === 0 && !enforceSending) {
        console.log(`Skipping summary for severity: ${severity}`);
        return;
    } else {
        console.log(`Sending summary for severity: ${severity}`);
        const silencedAlerts = await fetchSilencedAlerts();
        const silencedCount = silencedAlerts ? silencedAlerts.filter(severityFilter).length : null;
        const summaryMessage = createSummaryMessage(severity, alertsForSeverity, silencedCount);
        await matrix.sendMatrixNotification(summaryMessage);
    }
};

// Counts a resolved notification sent to the alert room towards the current burst of resolveds.
const recordResolvedNotification = () => {
    if (config.RESOLVED_SUMMARY_THRESHOLD === 0) return;

    const count = Number(getBotState('resolved_burst_count') ?? 0);
    setBotState('resolved_burst_count', String(count + 1));
    setBotState('resolved_burst_last', new Date().toISOString());
};

// Once no resolved notification was sent for RESOLVED_SUMMARY_DELAY minutes, the burst is over:
// if it reached RESOLVED_SUMMARY_THRESHOLD, follow up with the CRIT and WARN summaries so the
// current state is clear after a lot of resolved messages.
const checkResolvedSummary = async () => {
    const count = Number(getBotState('resolved_burst_count') ?? 0);
    if (count === 0) return;

    const last = new Date(getBotState('resolved_burst_last')).getTime();
    if (Date.now() - last < config.RESOLVED_SUMMARY_DELAY * 60 * 1000) return;

    // Reset before sending, so a failing summary is not retried every minute
    deleteBotState('resolved_burst_count');
    deleteBotState('resolved_burst_last');

    if (config.RESOLVED_SUMMARY_THRESHOLD === 0 || count < config.RESOLVED_SUMMARY_THRESHOLD) return;

    console.log(`${count} resolved notifications sent, following up with summaries`);
    await sendSummary("CRIT");
    await sendSummary("WARN");
};

// Sends persistent alert notifications and remembers which alerts they reference, so they can be muted via reactions
async function sendPersistentAlertNotifications(notifications) {
    for (const { message, alertIds } of notifications) {
        const sentEventId = await matrix.sendMatrixNotification(message);
        if (sentEventId) {
            alertIds.forEach((alertId, index) => {
                setMessageMap(sentEventId, alertId, index + 1);
            });
        }
    }
}

// Silences the given alert in Grafana and reports the result in Matrix. Returns true on success.
// roomId is the room the mute reaction came from: a private chat also gets the result.
async function createGrafanaSilence(alertId, roomId = matrix.roomID) {
    const alert = getActiveAlert(alertId);

    if (!alert) {
        console.error('Alert not found for silence:', alertId);
        return false;
    }

    const silenceResult = await sendGrafanaSilence(alert, new Date());
    const host = getAlertValue(alert, "host") ?? getAlertValue(alert, "instance") ?? "Unknown Host";
    const severity = getAlertValue(alert, "severity", "UNKNOWN");

    if (silenceResult) {
        console.log(`Alert ${alertId} silenced successfully.`);

        const message = `🔇 Alert silenced for 24h: ${severity} ${host} ${alert.labels.alertname}`;
        await matrix.sendMatrixNotification(message);
        if (roomId !== matrix.roomID) {
            await matrix.sendMatrixNotification(message, roomId);
        }
        deleteActiveAlert(alertId);
        deleteMessageMapByAlertId(alertId);
        return true;
    }

    await matrix.sendMatrixNotification(`Alert could not be silenced: ${severity} ${host} ${alert.labels.alertname}`, roomId);
    return false;
}

matrix.on("reaction", async (reaction) => {
    const { key, targetEventId, roomId, sender } = reaction;

    if (!hasMessageMap(targetEventId)) {
        return;
    }

    let alertIds = [];

    if (key === '🔇' || key === ':mute:') {
        // Silence every alert referenced by the message (a single one for initial alert messages,
        // possibly several for persistent alert notifications)
        alertIds = getAlertIdsFromEvent(targetEventId);
    } else {
        // Number reactions silence a single alert of a persistent alert notification
        const position = getPositionFromReactionKey(key);
        if (position === undefined) {
            return;
        }
        const alertId = getAlertIdFromEventPosition(targetEventId, position);
        if (alertId) {
            alertIds = [alertId];
        }
    }

    if (alertIds.length === 0) {
        return;
    }

    // Outside the alert room (i.e. in private chats) only permitted users may silence alerts
    if (roomId !== matrix.roomID && !(await isAllowedUser(matrix, sender))) {
        console.log(`Ignoring mute reaction from ${sender} in ${roomId}: not allowed.`);
        return;
    }

    console.log(`Received mute reaction ${key} in ${roomId} for event ${targetEventId}, alerts ${alertIds.join(', ')}`);

    let allSucceeded = true;
    for (const alertId of alertIds) {
        const success = await createGrafanaSilence(alertId, roomId);
        allSucceeded = allSucceeded && success;
    }

    // Several alerts of one message may be muted one by one, so avoid duplicate confirmation reactions
    const confirmation = allSucceeded ? '☑️' : '⛔️';
    if (!(await matrix.hasUserReacted(targetEventId, confirmation, roomId))) {
        await matrix.sendReaction(targetEventId, confirmation, roomId);
    }
});

matrix.on("loop", () => {
    setBotState('last_matrix_received', new Date().toISOString());
})

matrix.on("userMessage", async (event) => {
    const body = event.content?.body;
    // Commands in private chats are handled in subscriptions.js
    if (!body || event.room_id !== matrix.roomID) {
        return;
    }

    // Subscription commands (.subscribe etc.) in this room are handled in subscriptions.js

    if (body.startsWith(".summary")) {
        await matrix.sendReaction(event.event_id, '☑️');
        const parts = body.split(/\s+/);
        if (parts.length > 1) {
            const severity = parts[1].toUpperCase();
            console.log(`Received manual summary request for: ${severity}`);
            await pruneSilencedAlerts();
            await sendSummary(severity, true);
        } else {
            await matrix.sendMatrixNotification("Usage: .summary <severity> (e.g. CRITICAL, WARNING)");
        }
    }

    if (body.startsWith(".silences")) {
        await matrix.sendReaction(event.event_id, '☑️');
        const parts = body.split(/\s+/);
        const severity = parts.length > 1 && parts[1] ? parts[1].toUpperCase() : null;

        try {
            console.log("Fetching silenced alerts...");
            const [silencedAlerts, silences] = await Promise.all([fetchSilencedAlerts(), fetchGrafanaSilences()]);
            if (!silencedAlerts || !silences) {
                throw new Error("Grafana request failed (see bot log)");
            }

            const filtered = severity ? silencedAlerts.filter(getAlertSeverityFilterFunction(severity)) : silencedAlerts;
            const message = createSilencesMessage(filtered, silences, severity);
            await matrix.sendMatrixNotification(message);
        } catch (error) {
            console.error("Failed to fetch silences:", error);
            await matrix.sendReaction(event.event_id, '❌');
            await matrix.sendMatrixNotification(`Failed to fetch silences: ${error.message}`);
        }
    }

    if (body === ".reload-config") {
        await matrix.sendReaction(event.event_id, '☑️');
        try {
            console.log("Reloading configuration...");
            reloadConfig();
            
            // Update matrix server instance with new config
            const matrixUpdated = matrix.updateConfig(config.MATRIX_HOMESERVER_URL, config.MATRIX_ROOM_ID, config.MATRIX_ACCESS_TOKEN);

            if (matrixUpdated) {
                console.log("Matrix settings changed. Clearing stored Matrix message IDs.");
                deleteAllMessageMaps();
                deleteBotState('status_message_id');
            }

            await matrix.sendReaction(event.event_id, '✅');
            console.log("Configuration reloaded.");
        } catch (error) {
            console.error("Failed to reload config:", error);
            await matrix.sendReaction(event.event_id, '❌');
            await matrix.sendMatrixNotification(`Failed to reload config: ${error.message}`);
        }
    }
});

app.post('/webhook', async (req, res) => {
    try {
        const data = req.body;
        
        console.log('Received webhook:', JSON.stringify(data, null, 2));

        setBotState('last_webhook_received', new Date().toISOString());

        // Handle Grafana Unified Alerting (Prometheus style)
        if (data.alerts && Array.isArray(data.alerts)) {
            const alertsToNotify = [];

            // Filter and Deduplicate
            for (const alert of data.alerts) {
                const id = alert.fingerprint;
                const alertStatus = alert.status; // 'firing' or 'resolved'

                if (alertStatus === 'firing') {
                    if (!hasActiveAlert(id)) {
                        console.log(`New firing alert: ${id} (${alert.labels?.alertname})`);
                        alertsToNotify.push(alert);
                        alert.mentionsSent = { primary: false, secondary: false };
                    } else {
                        const existing = getActiveAlert(id);
                        alert.mentionsSent = existing.mentionsSent || { primary: false, secondary: false };    
                    }

                    // Always update/add the alert to map to keep latest state
                    setActiveAlert(id, alert);
                } else if (alertStatus === 'resolved') {
                    if (hasActiveAlert(id)) {
                        console.log(`Alert resolved: ${id} (${alert.labels?.alertname})`);
                        deleteActiveAlert(id);
                        deleteMessageMapByAlertId(id);
                        alertsToNotify.push(alert);
                    } else {
                        alertsToNotify.push(alert);
                    }
                }
            }

            if (alertsToNotify.length === 0) {
                console.log('No state changes detected (all alerts are duplicates). Skipping individual Matrix notification.');

                await sendPersistentAlertNotifications(checkMentionMessages(data.alerts, "webhook"));

                return res.status(200).send('Processed');
            }

            // Send separate message for each alert
            for (const a of alertsToNotify) {
               
                const matrixMessage = createMatrixMessage(a);

                const sentEventId = await matrix.sendMatrixNotification(matrixMessage);
                if (sentEventId && a.status === 'firing') {
                     const id = a.fingerprint;
                     setMessageMap(sentEventId, id);
                }
                if (a.status === 'resolved') {
                    recordResolvedNotification();
                }

                // Forward to private chats subscribed to this host
                await notifySubscribers(matrix, a);
            }

            // Prune zombie alerts (alerts that are in DB but not in the current webhook request, but ONLY for alertnames present in the webhook)
            const receivedAlertIds = new Set(data.alerts.map(a => a.fingerprint));
            const receivedAlertNames = new Set(data.alerts.map(a => a.labels?.alertname).filter(Boolean));
            const activeAlerts = getAllActiveAlerts();

            for (const activeAlert of activeAlerts) {
                const activeAlertName = activeAlert.labels?.alertname;
                if (activeAlertName && receivedAlertNames.has(activeAlertName) && !receivedAlertIds.has(activeAlert.fingerprint)) {
                    console.log(`Pruning zombie alert: ${activeAlert.fingerprint} (${activeAlertName})`);
                    deleteActiveAlert(activeAlert.fingerprint);
                    deleteMessageMapByAlertId(activeAlert.fingerprint);
                }
            }
        } 
        // Handle Legacy Grafana Alerting (No deduplication logic applied here as it's singular)
        else {
            const status = data.state;
            const title = data.title || 'Grafana Alert';
            const messageBody = data.message || 'No message provided';
            const ruleUrl = data.ruleUrl;

            const isAlerting = status === 'firing' || status === 'alerting';
            const icon = isAlerting ? '🚨' : '✅';
            const statusDisplay = isAlerting ? 'Firing' : 'Resolved';

            const matrixMessage = `## ${icon} ${statusDisplay}: ${title}\n\n` +
                                  `${messageBody}\n\n` +
                                  (ruleUrl ? `[View in Grafana](${ruleUrl})` : '');

            await matrix.sendMatrixNotification(matrixMessage);
        }
        
        console.log('Notification(s) sent to Matrix');
        res.status(200).send('Notification sent');

    } catch (error) {
        console.error('Error processing webhook:', error.message);
        res.status(500).send('Error processing webhook');
    }
});

let counter = 0;
// Periodic Summary Logic
const checkSummariesAndMentions = async () => {
    if (counter === 0 && config.KEEP_ALIVE_INTERVAL !== 0) {

        const lastWebhook = getBotState('last_webhook_received');
        const lastMatrix = getBotState('last_matrix_received');

        const statusMessage = `Last Matrix Check: ${lastMatrix ? formatTime(lastMatrix) : 'Never'} ` +
            `Last Webhook received: ${lastWebhook ? formatTime(lastWebhook) : 'Never'}`;
        const storedStatusId = getBotState('status_message_id');
        
        if (storedStatusId) {
            // Try to edit
            await matrix.editMessage(storedStatusId, statusMessage);
        } else {
            // Create new
            const newId = await matrix.sendMatrixNotification(statusMessage);
            await matrix.sendMatrixNotification("The above message will be updated continuously. Consider pining it to the channel.")
            if (newId) {
                setBotState('status_message_id', newId);
            }
        }
    }   
    counter = (counter + 1) % config.KEEP_ALIVE_INTERVAL;
    
    await pruneSilencedAlerts();

    // Check mentions
    await sendPersistentAlertNotifications(checkMentionMessages(getAllActiveAlerts(), "loop"));

    const sendCrit = await checkSchedule('CRIT', config.SUMMARY_SCHEDULE_CRIT || "6:00,14:30");
    const sendWarn = await checkSchedule('WARN', config.SUMMARY_SCHEDULE_WARN || "6:00,14:30");

    if (sendCrit) await sendSummary("CRIT");
    if (sendWarn) await sendSummary("WARN");

    await checkResolvedSummary();
};

// Check every minute. Errors are logged instead of becoming unhandled rejections, which would exit the process.
setInterval(() => {
    checkSummariesAndMentions().catch(error => console.error('Error in periodic check:', error));
}, 60 * 1000);

app.listen(config.PORT, () => {
    console.log(`Server is running on port ${config.PORT}`);
    matrix.listJoinedRooms();
});