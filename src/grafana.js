import { config } from "./config.js";

const sendGrafanaSilence = async (alert, start, end = new Date(0)) => {
    

    if (!config.GRAFANA_URL || !config.GRAFANA_API_KEY) {
        console.error('Grafana config missing, cannot silence');
        return false;
    }

    if (end < start) {
        // If end is before start (or default 0), set it to 24h from start
        end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    } else if (typeof end === 'number') {
        end = new Date(end);
    }

    const matchers = Object.entries(alert.labels).map(([name, value]) => ({
        name,
        value,
        isRegex: false,
        isEqual: true
    }));

    const payload = {
        matchers,
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
        createdBy: "Grafana2Matrix",
        comment: `Silenced via Matrix for 24h`
    };
    

    try {
        const response = await fetch(`${config.GRAFANA_URL}/api/alertmanager/grafana/api/v2/silences`, {
            method: 'POST',
            body: JSON.stringify(payload),
            headers: {
                'Authorization': `Bearer ${config.GRAFANA_API_KEY}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            console.error('Grafana response:', errorData);
            return false;
        }
        return true;
    } catch (error) {
        console.error('Failed to create silence:', error.message);
    }
    
}

// GET a JSON array from Grafana's alertmanager API. Returns null on any failure so callers
// can tell "Grafana says nothing" apart from "we couldn't ask Grafana".
const fetchGrafanaList = async (path) => {
    if (!config.GRAFANA_URL || !config.GRAFANA_API_KEY) {
        console.error(`Grafana config missing, cannot fetch ${path}`);
        return null;
    }

    try {
        const response = await fetch(`${config.GRAFANA_URL}/api/alertmanager/grafana/api/v2/${path}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${config.GRAFANA_API_KEY}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            console.error(`Grafana response for ${path} (${response.status}):`, errorData);
            return null;
        }

        const data = await response.json();
        if (!Array.isArray(data)) {
            console.error(`Unexpected Grafana response for ${path}:`, data);
            return null;
        }
        return data;
    } catch (error) {
        console.error(`Failed to fetch ${path}:`, error.message);
        return null;
    }
}

// Active silences, or null on failure.
// Note: the API's `filter` parameter takes label matchers that are applied to the silences'
// matchers, not a silence state, so expired/pending silences are dropped here instead.
const fetchGrafanaSilences = async () => {
    const silences = await fetchGrafanaList('silences');
    return silences && silences.filter(s => s.status?.state === 'active');
}

// Alert instances currently suppressed by at least one silence, or null on failure.
const fetchSilencedAlerts = async () => {
    const alerts = await fetchGrafanaList('alerts?silenced=true&active=false');
    return alerts && alerts
        .filter(a => a.fingerprint && a.status?.state === 'suppressed' && a.status?.silencedBy?.length > 0)
        .map(a => ({ ...a, labels: a.labels ?? {}, annotations: a.annotations ?? {} }));
}

// Set of fingerprints of silenced alert instances, or null on failure
// (callers must not prune state in that case).
const fetchSilencedAlertFingerprints = async () => {
    const alerts = await fetchSilencedAlerts();
    return alerts && new Set(alerts.map(a => a.fingerprint));
}

export { sendGrafanaSilence, fetchGrafanaSilences, fetchSilencedAlerts, fetchSilencedAlertFingerprints };