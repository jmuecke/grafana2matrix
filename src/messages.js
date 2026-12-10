import dayjs from 'dayjs';
import { getAlertValue, getMentionConfig, isCritical, isWarn , getAdditionalLabels, formatTime } from "./util.js";

// add dayjs plugins
import relativeTime from 'dayjs/plugin/relativeTime.js';
dayjs.extend(relativeTime);

// Keycap emojis used to number alerts in grouped messages. Reacting with one silences the matching alert.
const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

// Returns the 1-based position for a number emoji reaction key, or undefined if the key is not one.
// Variation selectors are ignored, since clients differ in whether they send them.
const getPositionFromReactionKey = (key) => {
    const normalize = (k) => k.replace(/\uFE0F/g, '');
    const index = NUMBER_EMOJIS.findIndex(e => normalize(e) === normalize(key));
    return index === -1 ? undefined : index + 1;
};

const createMatrixMessage = (a, { mentions = true } = {}) => {

    const alertName = a.labels?.alertname || 'Unknown Alert';
    const host = getAlertValue(a, "host") ?? getAlertValue(a, "instance") ?? "Unknown Host";
    const severity = getAlertValue(a, "severity", "UNKNOWN").toUpperCase();

    const additionalLabels = getAdditionalLabels(a);
    const summary = getAlertValue(a, "summary");
    const description = getAlertValue(a, "description") || getAlertValue(a, "message") || '';
    
    const isFiring = a.status === 'firing';
    let color; 
    let resolved = "";
    if (!isFiring) {
        color = '#007a00';
        resolved = "RESOLVED ";
    }
    else if (isWarn(severity)) {
        color = '#ff9100';
    } else {
        color = '#d20000';
    }

    let matrixMessage = `<font color="${color}">**${resolved}${severity}: ${alertName}**</font>\n`;
    matrixMessage += `**HOST: ${host}**\n`;

    for (const [label, value] of Object.entries(additionalLabels)) {
        matrixMessage += `**${label}: ${value}**\n`;
    }

    if (summary) {
        matrixMessage += `${summary}\n`;
    }
    
    if (description) {
        matrixMessage += `${description}\n`;
    }

    const mentionConfig = getMentionConfig();

    // Check for immediate mentions
    if (mentions && isFiring && mentionConfig[host]) {
        const config = mentionConfig[host];
        let immediateMentions = [];

        const checkImmediate = (type) => {
            const delayCrit = config[`delay_crit_${type}`];
            const delayWarn = config[`delay_warn_${type}`];

            if (isCritical(severity)) {
                return delayCrit === 0;
            } else if (isWarn(severity)) {
                return delayWarn === 0;
            }
            return false;
        };

        // Check all applicable types
        if (checkImmediate('secondary')) {
                immediateMentions.push(...config.secondary);
        } 
        if (checkImmediate('primary')) {
                immediateMentions.push(...config.primary);
        }
        
        // Deduplicate
        immediateMentions = [...new Set(immediateMentions)].map(v => `@${v}`);


        if (immediateMentions.length > 0) {
            matrixMessage += `\nAttention: ${immediateMentions.join(' ')}\n`;
        }
    }

    const links = [];
    // if (ruleUrl) {
    //     links.push(`[View in Grafana](${ruleUrl})`);
    // }
    
    if (links.length > 0) {
        matrixMessage += links.join(' | ');
    }
    return matrixMessage;
}

const createPersistentAlertMessage = (alertsWithUsers) => {
    // Expects alertsWithUsers to be an array of { alert, users } where users is the same for all items (logic handled by caller usually)
    // Actually the caller groups by users, so we can assume users are the same for the group passed in.
    
    if (!alertsWithUsers || alertsWithUsers.length === 0) return '';
    
    const users = alertsWithUsers[0].users;
    
    let msg = `## ⚠️ Persistent Alert Notification\n\n`;
    msg += `The following alerts have been active for a significant time:\n\n`;
    
    const numbered = alertsWithUsers.length > 1;

    alertsWithUsers.forEach((item, index) => {
        const alertName = item.alert.labels?.alertname || 'Unknown Alert';
        const host = getAlertValue(item.alert, "host") ?? getAlertValue(item.alert, "instance") ?? "Unknown Host";
        const summary = getAlertValue(item.alert, "summary");

        const prefix = numbered && index < NUMBER_EMOJIS.length ? NUMBER_EMOJIS[index] : '-';
        msg += `${prefix} **${alertName}** on **${host}**`;
        if (summary) {
            msg += `: ${summary}\n`;
        } else {
            msg += '\n';
        }
    });

    msg += `\nAttention: ${users.map(v => `@${v}`).join(' ')}\n`;

    if (numbered) {
        msg += `\nReact with 🔇 to silence all listed alerts for 24h, or with an alert's number to silence only that one.`;
    } else {
        msg += `\nReact with 🔇 to silence this alert for 24h.`;
    }
    return msg;
};

// silencedCount: number of silenced alerts of this severity, or null if Grafana couldn't be queried.
const createSilencedCountLine = (severity, silencedCount) => {
    if (silencedCount === null || silencedCount === undefined) {
        return `\nSilenced alerts could not be fetched from Grafana.\n`;
    }
    return `\nThere are currently ${silencedCount} silenced alerts for this severity. (List them with .silences ${severity})\n`;
};

const createSummaryMessage = (severity, alertsForSeverity, silencedCount = null) => {

    if (alertsForSeverity.length === 0) {
        let summaryMessage = `## 📋 ${severity} Alert Summary\n`;
        summaryMessage += "No active alerts!\n"
        summaryMessage += createSilencedCountLine(severity, silencedCount);
        return summaryMessage;
    }

    // Group by host
    const alertsByHost = {};
    for (const alert of alertsForSeverity) {
        const host = getAlertValue(alert, "host") ?? getAlertValue(alert, "instance") ?? "Unknown Host";
        if (!alertsByHost[host]) {
            alertsByHost[host] = [];
        }
        alertsByHost[host].push(alert);
    }

    const sortedHosts = Object.keys(alertsByHost).sort();

    let summaryMessage = `## 📋 ${severity} Alert Summary\n\n`;
        
    for (const host of sortedHosts) {
        summaryMessage += `**Host: ${host}**\n`;
        for (const alert of alertsByHost[host]) {
            const alertName = alert.labels?.alertname || 'Unknown Alert';
            const summary = getAlertValue(alert, "summary") || getAlertValue(alert, "description") || '';
            const additionalLabels = Object.values(getAdditionalLabels(alert)).join(', ');
            const alertDuration = dayjs(alert.startsAt).fromNow(true);

            summaryMessage += `- ${alertName}${additionalLabels ? ` (${additionalLabels})` : ''}${summary ? `: ${summary}` : ''} [active for ${alertDuration}]\n`;
        }
        summaryMessage += `\n`;
    }

    summaryMessage += createSilencedCountLine(severity, silencedCount);
    return summaryMessage;
}

const formatMatcher = (m) => {
    const isEqual = m.isEqual ?? true;
    const op = m.isRegex ? (isEqual ? '=~' : '!~') : (isEqual ? '=' : '!=');
    return `${m.name}${op}${m.value}`;
};

const endTime = (silence) => {
    const t = new Date(silence?.endsAt).getTime();
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
};

// Lists silenced alerts grouped by the silence(s) suppressing them.
// silencedAlerts: alert instances from /api/v2/alerts (already filtered by severity if requested)
// silences: active silences from /api/v2/silences, used to describe the silencedBy IDs
const createSilencesMessage = (silencedAlerts, silences, severity = null) => {
    const scope = severity ? ` (${severity})` : '';

    if (silencedAlerts.length === 0) {
        return `## 🔇 Silenced Alerts${scope}\n\nNo silenced alerts.`;
    }

    const silencesById = new Map(silences.map(s => [s.id, s]));

    // silence id -> alerts it suppresses. An alert covered by several silences appears under each.
    const groups = new Map();
    for (const alert of silencedAlerts) {
        for (const id of alert.status.silencedBy) {
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(alert);
        }
    }

    // Soonest-expiring silence first
    const silenceIds = [...groups.keys()].sort((a, b) => endTime(silencesById.get(a)) - endTime(silencesById.get(b)));

    let message = `## 🔇 Silenced Alerts${scope}: ${silencedAlerts.length} alerts, ${silenceIds.length} silences\n\n`;

    // Only use what MatrixServer.formatMessageBody understands: **bold**, links, one leading "## "
    // heading and plain lines. Same layout as the summary: a bold header line, then "- " lines.
    for (const id of silenceIds) {
        const silence = silencesById.get(id);

        if (silence) {
            const end = new Date(silence.endsAt);
            // Hide Grafana-internal matchers such as __alert_rule_uid__ unless they are all there is
            const allMatchers = silence.matchers ?? [];
            const visibleMatchers = allMatchers.filter(m => !m.name.startsWith('__'));
            const matchers = (visibleMatchers.length > 0 ? visibleMatchers : allMatchers).map(formatMatcher).join(', ');

            message += `**Silence until ${formatTime(end)} (${dayjs(end).fromNow()})**\n`;
            message += `Matchers: ${matchers || 'none'}\n`;
            message += `Created by ${silence.createdBy || 'Unknown'}: ${silence.comment || 'No comment'}\n`;
        } else {
            // Silence expired or was created between the two API calls
            message += `**Silence ${id}**\n`;
        }

        const alerts = groups.get(id).map(alert => {
            const alertName = alert.labels.alertname || 'Unknown Alert';
            const host = getAlertValue(alert, "host") ?? getAlertValue(alert, "instance") ?? "Unknown Host";
            const sev = getAlertValue(alert, "severity", "UNKNOWN").toUpperCase();
            return `- ${sev} ${alertName} on ${host}\n`;
        });
        message += alerts.sort().join('');
        message += `\n`;
    }

    return message;
};

export { NUMBER_EMOJIS, getPositionFromReactionKey, createMatrixMessage, createPersistentAlertMessage, createSummaryMessage, createSilencesMessage };
