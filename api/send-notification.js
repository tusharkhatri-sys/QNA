const { GoogleAuth } = require('google-auth-library');
const { createClient } = require('@supabase/supabase-js');

module.exports = async (req, res) => {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const authHeader = String(req.headers.authorization || '');
    const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!accessToken || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) return res.status(401).json({ error: 'Admin sign-in required.' });
    try {
        const authClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
        const { data, error } = await authClient.auth.getUser(accessToken);
        const ids = (process.env.ADMIN_USER_IDS || '').split(',').map(v => v.trim());
        if (error || !data?.user || !(ids.includes(data.user.id) || data.user.app_metadata?.role === 'admin')) return res.status(403).json({ error: 'Admin access required.' });
    } catch (_) { return res.status(401).json({ error: 'Invalid admin session.' }); }

    try {
        const { fcm_tokens, title, message } = req.body;
        if (!fcm_tokens || !Array.isArray(fcm_tokens) || fcm_tokens.length === 0 || fcm_tokens.length > 500) {
            return res.status(400).json({ error: 'Missing or invalid fcm_tokens array' });
        }

        const rawCreds = process.env.FIREBASE_SERVICE_ACCOUNT;
        if (!rawCreds) {
            console.error("CRITICAL: Missing FIREBASE_SERVICE_ACCOUNT");
            return res.status(500).json({ error: 'Server config error' });
        }

        let credentials;
        try {
            credentials = JSON.parse(rawCreds);
        } catch (e) {
            return res.status(500).json({ error: 'Invalid FIREBASE_SERVICE_ACCOUNT format' });
        }

        const auth = new GoogleAuth({
            credentials,
            scopes: ['https://www.googleapis.com/auth/firebase.messaging']
        });
        const client = await auth.getClient();
        const { token: accessToken } = await client.getAccessToken();

        let successCount = 0;
        let failureCount = 0;

        for (const token of fcm_tokens) {
            try {
                const response = await fetch(`https://fcm.googleapis.com/v1/projects/${credentials.project_id}/messages:send`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${accessToken}`
                    },
                    body: JSON.stringify({
                        message: {
                            token: token,
                            notification: { title, body: message },
                            android: { notification: { sound: "default", priority: "high" } },
                            apns: { payload: { aps: { sound: "default" } } }
                        }
                    })
                });
                
                if (response.ok) successCount++;
                else {
                    failureCount++;
                }
            } catch (networkErr) {
                failureCount++;
            }
        }
        return res.status(200).json({ success: true, successCount, failureCount });
    } catch (error) {
        console.error("Fatal Notification Error:", error);
        return res.status(500).json({ error: 'Internal Server Error' });
    }
};
