const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { createClient } = require('@supabase/supabase-js');
const { GoogleAuth } = require('google-auth-library');
const crypto = require('crypto');
const { promisify } = require('util');

// Load local configuration before reading process.env. Vercel injects these values itself.
if (typeof process.loadEnvFile === 'function') {
    try { process.loadEnvFile(); } catch (_) {}
}

const http = require('http');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

app.use(cors({
    origin(origin, callback) {
        const allowed = (process.env.CORS_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
        if (!origin) return callback(null, true);
        return callback(null, allowed.includes(origin));
    }
}));
app.use(express.json({ limit: '5mb' }));

// --- SECURITY HEADERS ---
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    next();
});

// --- IN-MEMORY RATE LIMITER (brute-force & abuse protection) ---
function createRateLimiter({ windowMs, max, message }) {
    const hits = new Map();
    setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of hits) {
            if (now > entry.resetAt) hits.delete(key);
        }
    }, Math.min(windowMs, 60000)).unref?.();

    return (req, res, next) => {
        const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
        const now = Date.now();
        let entry = hits.get(ip);
        if (!entry || now > entry.resetAt) {
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(ip, entry);
        }
        entry.count += 1;
        if (entry.count > max) {
            return res.status(429).json({
                success: false,
                message: message || 'Too many requests. Please wait a few minutes and try again.'
            });
        }
        next();
    };
}

const authLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 15,
    message: 'Too many login/register attempts. Please try again in 15 minutes.'
});

const apiLimiter = createRateLimiter({
    windowMs: 60 * 1000, // 1 minute
    max: 120,
    message: 'Rate limit exceeded. Please slow down.'
});
const expensiveLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 10,
    message: 'This operation is rate limited. Please try again in a minute.'
});

app.use('/api/', apiLimiter);
app.use('/api/students/login', authLimiter);
app.use('/api/students/register', authLimiter);

app.use(express.static(path.join(__dirname, 'public')));

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) console.warn('[WARN] SUPABASE_URL and SUPABASE_ANON_KEY are required for Supabase access.');
if (!SUPABASE_SERVICE_ROLE_KEY) console.warn('[WARN] SUPABASE_SERVICE_ROLE_KEY is missing. Admin API calls use the signed-in admin token; student and exam server operations that need elevated database access may fail.');
const authClient = createClient(SUPABASE_URL || '', SUPABASE_ANON_KEY || '', { auth: { persistSession: false, autoRefreshToken: false } });
const supabase = createClient(SUPABASE_URL || '', SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY || '', { auth: { persistSession: false, autoRefreshToken: false } });

const configuredAdminIds = new Set((process.env.ADMIN_USER_IDS || '90845cf3-56cf-4455-bc9c-11a5bfb36d17').split(',').map(v => v.trim()).filter(Boolean));
async function requireAdmin(req, res, next) {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ success: false, message: 'Admin sign-in required.' });
    try {
        const { data, error } = await authClient.auth.getUser(token);
        const user = data?.user;
        const allowed = !!user && (configuredAdminIds.has(user.id) || user.app_metadata?.role === 'admin');
        if (error || !allowed) return res.status(403).json({ success: false, message: 'Admin access required.' });
        req.adminUser = user;
        req.adminDb = createClient(SUPABASE_URL || '', SUPABASE_ANON_KEY || '', {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { headers: { Authorization: `Bearer ${token}` } }
        });
        next();
    } catch (_) {
        return res.status(401).json({ success: false, message: 'Invalid or expired admin session.' });
    }
}

const scryptAsync = promisify(crypto.scrypt);
async function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const key = await scryptAsync(password, salt, 64);
    return `scrypt$${salt}$${Buffer.from(key).toString('hex')}`;
}
async function verifyPassword(password, stored) {
    if (!stored) return false;
    if (!stored.startsWith('scrypt$')) return stored === password; // one-time legacy migration on successful login
    const [, salt, expectedHex] = stored.split('$');
    const actual = Buffer.from(await scryptAsync(password, salt, 64));
    const expected = Buffer.from(expectedHex, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const studentTokenSecret = process.env.STUDENT_SESSION_SECRET || SUPABASE_SERVICE_ROLE_KEY || '';
function makeStudentToken(student) {
    if (!studentTokenSecret) return null;
    const payload = Buffer.from(JSON.stringify({ id: student.id, email: student.email, name: student.name, exp: Date.now() + 12 * 60 * 60 * 1000 })).toString('base64url');
    const signature = crypto.createHmac('sha256', studentTokenSecret).update(payload).digest('base64url');
    return `${payload}.${signature}`;
}
function decodeStudentToken(raw) {
    const [payload, signature] = raw.split('.');
    if (!payload || !signature || !studentTokenSecret) return null;
    try {
        const expected = crypto.createHmac('sha256', studentTokenSecret).update(payload).digest();
        const actual = Buffer.from(signature, 'base64url');
        const user = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected) || user.exp < Date.now()) return null;
        return user;
    } catch (_) { return null; }
}
function requireStudent(req, res, next) {
    const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const user = decodeStudentToken(raw);
    if (!user) return res.status(401).json({ success: false, message: 'Student session expired. Sign in again.' });
    req.student = user;
    next();
}

// Limits exam-taking APIs to the packaged Windows client request path. This is
// defense in depth only: an HTTP header can be copied by a determined user.
function requireExamClient(req, res, next) {
    if (String(req.headers['x-qna-exam-client'] || '') !== 'windows-electron') {
        return res.status(403).json({ success: false, message: 'Use the QNA Windows exam application to take assessments.' });
    }
    next();
}

function escapeHTML(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/[&<>'"]/g, tag => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;'
    }[tag] || tag));
}

// Sanitize codes to prevent prototype pollution
function sanitizeCode(code) {
    const upper = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').substring(0, 10);
    if (['__PROTO__', 'CONSTRUCTOR', 'PROTOTYPE'].includes(upper)) return null;
    return upper;
}

// Generate unique 6 character code
function generateCode() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
}

// === API ROUTES ===

// 1. Create a test (Admin)
app.post('/api/tests', requireAdmin, async (req, res) => {
    try {
        const { name, duration, topicConfig } = req.body;
        let code = generateCode();

        const newTest = {
            code,
            name: escapeHTML(name || 'Untitled Test').substring(0, 100),
            duration: Math.min(Math.max(parseInt(duration) || 30, 1), 300),
            topicConfig: topicConfig || {},
            isActive: true,
            students: [],
            liveStudents: {},
            createdAt: new Date().toISOString()
        };

        const { error } = await req.adminDb.from('tests').insert({ code, data: newTest });
        if (error) {
            return res.status(500).json({ success: false, message: 'Database error: ' + error.message });
        }

        res.json({ success: true, code, test: newTest });
    } catch (e) {
        console.error('POST /api/tests error:', e.message);
        res.status(500).json({ success: false, message: 'Server error. Please try again.' });
    }
});

// 2. Get all tests (Admin)
app.get('/api/tests', async (req, res) => {
    try {
        const { data, error } = await supabase.from('tests').select('code, session, is_published, data');
        if (error || !data) return res.json([]);
        const testsList = data.map(row => ({
            code: row.code,
            data: {
                name: row.data?.name || 'Assessment',
                duration: row.data?.duration || 0,
                topicConfig: row.data?.topicConfig || {},
                isActive: row.data?.isActive,
                isRandomMix: !!row.data?.isRandomMix,
                randomTotal: row.data?.randomTotal || 0,
                createdAt: row.data?.createdAt || null
            },
            name: row.data?.name || 'Assessment',
            duration: row.data?.duration || 0,
            questionCount: Array.isArray(row.data?.questions) ? row.data.questions.length : (row.data?.isRandomMix ? Number(row.data?.randomTotal) || 0 : Object.values(row.data?.topicConfig || {}).reduce((sum, value) => sum + (value?.mode === 'manual' ? (value.indices || []).length : Number(value) || 0), 0)),
            isActive: row.data?.isActive === true || row.data?.isActive === 'active',
            session: row.session || null,
            isPublished: !!row.is_published,
            createdAt: row.data?.createdAt || null
        })).filter(row => row.isActive || row.isPublished);
        res.json(testsList.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));
    } catch (e) {
        console.error('GET /api/tests error:', e.message);
        res.json([]);
    }
});

// 3. Join a test (Student)
app.get('/api/tests/:code', requireExamClient, requireStudent, async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).json({ success: false, message: 'Invalid code.' });

        const studentEmail = req.student.email;

        const { data, error } = await supabase.from('tests').select('data').eq('code', code).single();

        if (data && data.data) {
            if (data.data.isActive === false || data.data.isActive === 'stopped' || data.data.isActive === 'archived') return res.status(403).json({ success: false, message: 'This test has been ended by the Admin.' });

            // Check if student already submitted this test
            if (studentEmail && data.data.students && data.data.students.length > 0) {
                const alreadySubmitted = data.data.students.find(s =>
                    s.studentEmail && s.studentEmail.toLowerCase() === studentEmail
                );
                if (alreadySubmitted) {
                    return res.status(403).json({ success: false, message: 'You have already taken this test. Each student can only attempt a test once.' });
                }
            }

            let questions = Array.isArray(data.data.questions) ? data.data.questions : [];
            if (questions.length === 0 && data.data.topicConfig) {
                const { data: bankRows, error: bankError } = await supabase.from('questions').select('*').order('created_at', { ascending: false });
                if (bankError) throw bankError;
                const grouped = new Map();
                for (const row of bankRows || []) {
                    const topic = row.topic || 'General';
                    if (!grouped.has(topic)) grouped.set(topic, []);
                    grouped.get(topic).push({ qid: row.id, q: row.question_text, o: [row.option_a, row.option_b, row.option_c, row.option_d], a: ['a', 'b', 'c', 'd'].indexOf(String(row.correct_option).toLowerCase()) });
                }
                const shuffle = values => values.map(v => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
                const topics = new Map(grouped);
                if (data.data.isRandomMix) {
                    questions = shuffle([...topics.values()].flat()).slice(0, Math.max(1, Math.min(500, Number(data.data.randomTotal) || 50)));
                } else {
                    for (const [topic, config] of Object.entries(data.data.topicConfig || {})) {
                        const pool = topics.get(topic) || [];
                        if (config && typeof config === 'object' && config.mode === 'manual' && Array.isArray(config.indices)) {
                            questions.push(...config.indices.map(index => pool[Number(index)]).filter(Boolean));
                        } else {
                            questions.push(...shuffle([...pool]).slice(0, Math.max(0, Math.min(500, Number(config) || 0))));
                        }
                    }
                    questions = shuffle(questions);
                }
            }

            const safeQuestions = questions.map((q, index) => ({
                qid: q.qid || `legacy:${index}`,
                q: q.q || '',
                o: Array.isArray(q.o) ? q.o : [],
                q_hi: q.q_hi || null,
                o_hi: Array.isArray(q.o_hi) ? q.o_hi : null
            }));
            const testData = {
                code: data.data.code,
                name: data.data.name,
                duration: data.data.duration,
                topicConfig: data.data.topicConfig,
                isRandomMix: !!data.data.isRandomMix,
                randomTotal: data.data.randomTotal || 0,
                isActive: data.data.isActive,
                passScore: data.data.passScore || 40,
                questions: safeQuestions
            };
            res.json({ success: true, test: testData });
        } else {
            res.status(404).json({ success: false, message: 'Test not found or invalid code.' });
        }
    } catch (e) {
        console.error('GET /api/tests/:code error:', e.message);
        res.status(500).json({ success: false, message: 'Server error.' });
    }
});

app.get('/api/tests/:code/status', requireExamClient, requireStudent, async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        const email = req.student.email;
        if (!code) return res.status(400).json({ success: false });
        const { data, error } = await supabase.from('tests').select('data, is_published').eq('code', code).maybeSingle();
        if (error || !data?.data) return res.status(404).json({ success: false });
        const test = data.data;
        return res.json({
            success: true,
            isActive: test.isActive === true || test.isActive === 'active',
            isOnHold: test.isActive === 'hold',
            isPublished: !!data.is_published,
            questionCount: Array.isArray(test.questions) ? test.questions.length : 0,
            forceClosed: !!(email && (test.forceClosedStudents || []).some(v => String(v).toLowerCase() === email))
        });
    } catch (_) {
        return res.status(500).json({ success: false });
    }
});

app.post('/api/exams/verify', requireExamClient, requireStudent, async (req, res) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase().slice(0, 254);
        const code = sanitizeCode(req.body.code);
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !code) return res.status(400).json({ success: false, message: 'Enter a valid email and exam code.' });
        if (req.student.email !== email) return res.status(403).json({ success: false, message: 'Student identity mismatch.' });
        const [{ data: student }, { data: test }] = await Promise.all([
            supabase.from('students').select('name,email').eq('email', email).maybeSingle(),
            supabase.from('tests').select('code,data').eq('code', code).maybeSingle()
        ]);
        if (!student) return res.status(404).json({ success: false, message: 'Student not found. Check the registered email.' });
        if (!test?.data || !['active', true].includes(test.data.isActive)) return res.status(404).json({ success: false, message: 'Exam not found or no longer active.' });
        const submitted = (test.data.students || []).some(s => String(s.studentEmail || '').toLowerCase() === email);
        if (submitted) return res.status(409).json({ success: false, message: 'A submission already exists for this student.' });
        const questions = Array.isArray(test.data.questions) ? test.data.questions.map((q, index) => ({ qid: `legacy:${index}`, q: q.q || '', o: Array.isArray(q.o) ? q.o : [], q_hi: q.q_hi || null, o_hi: Array.isArray(q.o_hi) ? q.o_hi : null })) : [];
        return res.json({ success: true, student: { name: student.name, email: student.email }, test: { code, name: test.data.name, duration: test.data.duration, topicConfig: test.data.topicConfig, questions, isRandomMix: test.data.isRandomMix, randomTotal: test.data.randomTotal, passScore: test.data.passScore, isActive: test.data.isActive } });
    } catch (error) {
        console.error('Exam verification failed:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to verify exam right now.' });
    }
});

app.post('/api/results/lookup', authLimiter, async (req, res) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase().slice(0, 254);
        const dob = String(req.body.dob || '').trim().slice(0, 20);
        if (!email || !dob) return res.status(400).json({ success: false, message: 'Email and date of birth are required.' });
        const { data: student } = await supabase.from('students').select('name,email,password,password_hash,metadata').eq('email', email).maybeSingle();
        if (!student) return res.status(401).json({ success: false, message: 'Student details could not be verified.' });
        const stored = student.password_hash || student.metadata?.dob || student.password || '';
        if (!await verifyPassword(dob, stored)) return res.status(401).json({ success: false, message: 'Student details could not be verified.' });
        const { data: tests, error } = await supabase.from('tests').select('code,data,is_published').eq('is_published', true).order('created_at', { ascending: false }).limit(100);
        if (error) throw error;
        let found = null;
        for (const test of tests || []) {
            const row = (test.data?.students || []).find(s => String(s.studentEmail || '').toLowerCase() === email);
            if (row) { found = { name: test.data?.name || test.code, passScore: test.data?.passScore || 40, result: row }; break; }
        }
        if (!found) return res.status(404).json({ success: false, message: 'No published result was found for this student.' });
        return res.json({ success: true, student: { name: student.name, email: student.email, trade: student.metadata?.trade || '' }, test: found.name, passScore: found.passScore, result: found.result });
    } catch (error) {
        console.error('Result lookup failed:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to load results right now.' });
    }
});

// 4. Update test progress (Student)
app.post('/api/tests/:code/progress', requireExamClient, requireStudent, async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).end();

        let { studentName, answered, total, studentEmail } = req.body;
        studentName = escapeHTML(req.student.name || studentName || 'Unknown').substring(0, 50);
        studentEmail = String(studentEmail || req.student.email).trim().toLowerCase().slice(0, 120);
        if (studentEmail !== req.student.email) return res.status(403).json({ success: false, message: 'Student identity mismatch.' });
        answered = Math.max(0, parseInt(answered) || 0);
        total = Math.max(1, parseInt(total) || 1);

        const entry = { studentName, studentEmail, answered, total, lastUpdated: new Date().toISOString() };
        const { data: updated, error } = await supabase.rpc('upsert_test_live_progress', {
            p_test_code: code,
            p_email_key: studentEmail,
            p_live_entry: entry
        });
        if (error) throw error;
        if (!updated) return res.status(404).json({ success: false, message: 'Test not found or no longer active.' });
        res.json({ success: true });
    } catch (e) {
        console.error('POST /api/tests/:code/progress error:', e.message);
        res.status(500).json({ success: false });
    }
});

// 5. Submit test results (Student)
app.post('/api/tests/:code/submit', requireExamClient, requireStudent, async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).end();

        let { studentName, studentEmail, answers } = req.body;
        studentName = escapeHTML(studentName || 'Unknown').substring(0, 50);
        // DO NOT escape email — it must match raw email stored in students table
        studentEmail = String(studentEmail || '').substring(0, 100).trim().toLowerCase();
        if (studentEmail && req.student.email !== studentEmail) return res.status(401).json({ success: false, message: 'Sign in again before submitting this exam.' });
        studentEmail = req.student.email;
        studentName = escapeHTML(req.student.name || studentName || 'Unknown').substring(0, 50);
        if (!Array.isArray(answers) || answers.length === 0 || answers.length > 500) return res.status(400).json({ success: false, message: 'Invalid answer submission.' });

        const { data } = await supabase.from('tests').select('data').eq('code', code).single();

        if (data && data.data) {
            let testObj = data.data;
            if (testObj.isActive === 'stopped' || testObj.isActive === 'archived' || testObj.isActive === false) return res.status(403).json({ success: false, message: 'This test is closed.' });
            if (!testObj.students) testObj.students = [];
            if (!testObj.liveStudents) testObj.liveStudents = {};

            const normalizedEmail = studentEmail.toLowerCase();
            if (normalizedEmail && testObj.students.some(s => String(s.studentEmail || '').toLowerCase() === normalizedEmail)) {
                return res.status(409).json({ success: false, message: 'A result has already been submitted for this account.' });
            }
            const storedQuestions = Array.isArray(testObj.questions) ? testObj.questions : [];
            const dbIds = answers.map(a => String(a.questionId || '')).filter(id => /^[0-9a-f-]{36}$/i.test(id));
            const dbRows = dbIds.length ? (await supabase.from('questions').select('id,question_text,option_a,option_b,option_c,option_d,correct_option').in('id', dbIds)).data || [] : [];
            const dbById = new Map(dbRows.map(row => [row.id, row]));
            let score = 0;
            const detailedResults = [];
            const seenQuestionIds = new Set();
            for (const answer of answers) {
                const questionId = String(answer.questionId || '');
                if (!questionId || seenQuestionIds.has(questionId)) continue;
                seenQuestionIds.add(questionId);
                let question;
                let correctText;
                if (questionId.startsWith('legacy:')) {
                    const index = Number(questionId.slice(7));
                    question = storedQuestions[index];
                    if (question && Array.isArray(question.o) && Number.isInteger(question.a)) correctText = question.o[question.a];
                } else {
                    const row = dbById.get(questionId);
                    if (row) {
                        question = { q: row.question_text, o: [row.option_a, row.option_b, row.option_c, row.option_d] };
                        correctText = row[`option_${row.correct_option}`];
                    }
                }
                if (!question || !Array.isArray(question.o) || typeof correctText !== 'string') continue;
                // Never trust options supplied by the browser: a candidate could inject the
                // correct choice into that array and manipulate the stored review data.
                const shownOptions = question.o.map(value => String(value));
                const selectedText = answer.answerText === null ? null : String(answer.answerText);
                const correctAnswerIndex = shownOptions.indexOf(correctText);
                const studentAnswerIndex = selectedText === null ? null : shownOptions.indexOf(selectedText);
                if (selectedText !== null && selectedText === correctText) score++;
                detailedResults.push({ questionText: String(question.q || '').slice(0, 2000), options: shownOptions.slice(0, 8), correctAnswerIndex, studentAnswerIndex });
            }
            if (detailedResults.length === 0) return res.status(400).json({ success: false, message: 'No valid answers matched this test.' });
            const total = detailedResults.length;
            const percentScored = Math.round((score / total) * 100);
            const passed = percentScored >= (Number(testObj.passScore) || 40);
            const submission = {
                studentName,
                studentEmail,
                score,
                total,
                percentScored,
                passed,
                detailedResults,
                submittedAt: new Date().toISOString()
            };
            const { data: saved, error: updateError } = await supabase.rpc('submit_test_result_atomic', {
                p_test_code: code,
                p_student_email: normalizedEmail,
                p_payload: submission
            });
            if (updateError) throw updateError;
            if (!saved) return res.status(409).json({ success: false, message: 'A result has already been submitted for this account.' });
            res.json({ success: true, score, total, percentScored, passed, detailedResults, message: 'Results submitted successfully!' });
        } else {
            res.status(404).json({ success: false, message: 'Test not found.' });
        }
    } catch (e) {
        console.error('POST /api/tests/:code/submit error:', e.message);
        res.status(500).json({ success: false, message: 'Server error during submission.' });
    }
});

// 6. Register Trainee (Admin Only — Reg No + DOB, no email/password)
app.post('/api/students/register', requireAdmin, async (req, res) => {
    try {
        let {
            name,
            regNo = req.body.registrationNumber ?? req.body.registration_number ?? req.body.roll_no,
            dob = req.body.dateOfBirth ?? req.body.date_of_birth ?? req.body.birthDate,
            trade,
            session
        } = req.body;
        name = escapeHTML(String(name || '')).trim().substring(0, 80);
        regNo = String(regNo || '').trim().toUpperCase().replace(/[^A-Z0-9\-\/_]/g, '').substring(0, 40);
        dob = String(dob || '').trim().substring(0, 20);
        const localizedDate = dob.match(/^(\d{2})[-/.](\d{2})[-/.](\d{4})$/);
        if (localizedDate) dob = `${localizedDate[3]}-${localizedDate[2]}-${localizedDate[1]}`;
        trade = String(trade || 'CSA').trim().substring(0, 50);

        if (!name || !regNo || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
            return res.status(400).json({ success: false, message: 'Name, Registration Number, and Date of Birth are required.' });
        }
        const date = new Date(`${dob}T00:00:00Z`);
        if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dob) {
            return res.status(400).json({ success: false, message: 'Enter a valid date of birth.' });
        }

        const key = regNo.toLowerCase();

        // Check duplicate Registration Number
        const { data: existing, error: lookupError } = await req.adminDb.from('students').select('id').eq('email', key).maybeSingle();
        if (lookupError) throw lookupError;
        if (existing) {
            return res.status(400).json({ success: false, message: `Registration Number "${regNo}" is already registered.` });
        }

        // Resolve session
        let assignedSession = session ? String(session).trim().substring(0, 50) : '';
        if (!assignedSession) {
            const { data: activeSession } = await req.adminDb
                .from('sessions')
                .select('name')
                .eq('is_active', true)
                .maybeSingle();
            assignedSession = activeSession?.name || '2025-2026';
        }

        const passwordHash = await hashPassword(dob);
        const newStudent = {
            name,
            email: key,          // stored uniquely for lookup & test attempt tracking
            password_hash: passwordHash,
            session: assignedSession,
            metadata: { reg_no: regNo, trade }
        };

        const { data, error } = await req.adminDb.from('students').insert([newStudent]).select('id, name, email, session, metadata, created_at').single();
        if (error) return res.status(500).json({ success: false, message: error.message });

        res.json({ success: true, student: data, message: 'Trainee registered successfully!' });
    } catch (e) {
        console.error('POST /api/students/register error:', e.message);
        res.status(500).json({ success: false, message: 'Server error during registration.' });
    }
});

app.post('/api/students/profile', async (req, res) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ success: false, message: 'Student sign-in required.' });
    try {
        const { data: authData, error: authError } = await authClient.auth.getUser(token);
        const user = authData?.user;
        if (authError || !user?.email) return res.status(401).json({ success: false, message: 'Invalid student session.' });
        const name = String(req.body.name || user.user_metadata?.full_name || 'Trainee').trim().slice(0, 80);
        const trade = String(req.body.trade || user.user_metadata?.trade || 'CSA').trim().slice(0, 50);
        const sessionId = String(req.body.session_id || user.user_metadata?.session_id || '');
        let sessionName = null;
        if (sessionId) {
            const { data: session } = await supabase.from('sessions').select('name').eq('id', sessionId).maybeSingle();
            sessionName = session?.name || sessionId.slice(0, 50);
        }
        const { error } = await supabase.from('students').upsert({
            auth_user_id: user.id, name, email: user.email.toLowerCase(), session: sessionName || '2025-2026',
            metadata: { trade }
        }, { onConflict: 'email' });
        if (error) throw error;
        return res.json({ success: true });
    } catch (error) {
        console.error('Student profile sync failed:', error.message);
        return res.status(500).json({ success: false, message: 'Unable to save student profile.' });
    }
});

// 7. Trainee Exam Entry (Reg No + DOB)
app.post('/api/students/login', requireExamClient, async (req, res) => {
    try {
        const regNo = String(req.body.regNo || req.body.email || '').trim().toUpperCase().replace(/[^A-Z0-9\-\/_]/g, '').substring(0, 40);
        const dob = String(req.body.dob || req.body.password || '').trim().substring(0, 20);

        if (!regNo || !dob) {
            return res.status(400).json({ success: false, message: 'Registration Number and Date of Birth are required.' });
        }

        const key = regNo.toLowerCase();
        const { data, error } = await supabase.from('students')
            .select('id, name, email, password, password_hash, session, metadata, created_at')
            .eq('email', key)
            .maybeSingle();

        if (error || !data) {
            return res.status(401).json({ success: false, message: 'Registration Number not found. Please contact your Admin.' });
        }

        const storedPassword = data.password_hash || (data.metadata && data.metadata.dob) || data.password || '';
        if (!await verifyPassword(dob, storedPassword)) {
            return res.status(401).json({ success: false, message: 'Date of Birth does not match this Registration Number.' });
        }

        // Migrate legacy plaintext credentials after a successful login.
        if (!data.password_hash) {
            const passwordHash = await hashPassword(dob);
            const metadata = { ...(data.metadata || {}) };
            delete metadata.dob;
            await supabase.from('students').update({ password_hash: passwordHash, password: null, metadata }).eq('id', data.id);
        }

        const accessToken = makeStudentToken(data);
        if (!accessToken) return res.status(503).json({ success: false, message: 'Student sessions are not configured.' });

        res.json({
            success: true,
            accessToken,
            student: {
                id: data.id,
                name: data.name,
                regNo: (data.metadata && data.metadata.reg_no) || regNo,
                email: data.email,
                trade: (data.metadata && data.metadata.trade) || 'CSA',
                session: data.session
            }
        });
    } catch (e) {
        console.error('POST /api/students/login error:', e.message);
        res.status(500).json({ success: false, message: 'Server error during exam entry.' });
    }
});

// 8. Admin Get All Students
app.get('/api/students', requireAdmin, async (req, res) => {
    try {
        const { data, error } = await req.adminDb.from('students').select('id, name, email, session, metadata, created_at').order('created_at', { ascending: false });
        if (error) {
            console.error('GET /api/students database error:', error.message);
            return res.status(500).json({ success: false, message: 'Could not load trainees.' });
        }
        res.json(data || []);
    } catch (e) {
        console.error('GET /api/students error:', e.message);
        res.status(500).json({ success: false, message: 'Could not load trainees.' });
    }
});

// 9. Admin Delete Student
app.delete('/api/students/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        if (!id || id.length > 50) return res.status(400).json({ success: false });
        const { error } = await req.adminDb.from('students').delete().eq('id', id);
        if (error) return res.status(500).json({ success: false });
        res.json({ success: true });
    } catch (e) {
        console.error('DELETE /api/students/:id error:', e.message);
        res.status(500).json({ success: false });
    }
});

// 10. Student Test History & Analytics
app.get('/api/students/:email/history', requireStudent, async (req, res) => {
    try {
        const email = decodeURIComponent(req.params.email).trim().toLowerCase();
        if (req.student.email !== email) return res.status(403).json({ success: false, message: 'Cannot view another student history.' });
        const { data, error } = await supabase.from('tests').select('data,is_published');
        if (error || !data) return res.json([]);

        let history = [];
        data.forEach(row => {
            if (!row.is_published) return;
            const test = row.data;
            if (test && test.students) {
                // Match both raw and potentially escaped emails
                const studentSub = test.students.find(s =>
                    s.studentEmail === email ||
                    s.studentEmail?.toLowerCase() === email
                );
                if (studentSub) {
                    history.push({
                        testCode: test.code,
                        testName: test.name,
                        score: studentSub.score,
                        total: studentSub.total,
                        submittedAt: studentSub.submittedAt
                    });
                }
            }
        });

        res.json(history.sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt)));
    } catch (e) {
        console.error('GET /api/students/:email/history error:', e.message);
        res.json([]);
    }
});

// 11. Admin: Toggle Test Status
app.post('/api/tests/:code/status', requireAdmin, async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).json({ success: false });
        const { isActive } = req.body;

        const { data } = await supabase.from('tests').select('data').eq('code', code).single();
        if (data && data.data) {
            let testObj = data.data;
            testObj.isActive = !!isActive;
            const { error } = await req.adminDb.from('tests').update({ data: testObj }).eq('code', code);
            if (error) throw error;
            res.json({ success: true });
        } else {
            res.status(404).json({ success: false });
        }
    } catch (e) {
        console.error('POST /api/tests/:code/status error:', e.message);
        res.status(500).json({ success: false });
    }
});

// 12. Admin: Delete Test
app.delete('/api/tests/:code', requireAdmin, async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).json({ success: false });
        const { error } = await req.adminDb.from('tests').delete().eq('code', code);
        res.json({ success: !error });
    } catch (e) {
        console.error('DELETE /api/tests/:code error:', e.message);
        res.status(500).json({ success: false });
    }
});

// 13. Global Leaderboard (Accuracy-based: Average % across all tests)
app.get('/api/leaderboard', async (req, res) => {
    try {
        const { data, error } = await supabase.from('tests').select('data,is_published');
        if (error || !data) return res.json([]);

        let studentScores = {};
        data.forEach(row => {
            if (!row.is_published) return;
            if (row.data && row.data.students) {
                row.data.students.forEach(s => {
                    if (!s.studentEmail) return;
                    const emailKey = s.studentEmail.toLowerCase();
                    const studentScore = parseInt(s.score) || 0;
                    const studentTotal = parseInt(s.total) || 1;
                    if (!studentScores[emailKey]) {
                        studentScores[emailKey] = {
                            name: s.studentName,
                            totalScore: 0,
                            totalPossible: 0,
                            testsTaken: 0
                        };
                    }
                    studentScores[emailKey].totalScore += studentScore;
                    studentScores[emailKey].totalPossible += studentTotal;
                    studentScores[emailKey].testsTaken += 1;
                });
            }
        });

        // Calculate average percentage for each student
        const leaderboard = Object.values(studentScores).map(s => ({
            name: s.name || 'Trainee',
            testsTaken: s.testsTaken,
            avgPercent: s.totalPossible > 0 ? Math.round((s.totalScore / s.totalPossible) * 100) : 0
        }));

        // Sort by accuracy (avgPercent) descending, tiebreaker: more tests taken wins
        leaderboard.sort((a, b) => {
            if (b.avgPercent !== a.avgPercent) return b.avgPercent - a.avgPercent;
            return b.testsTaken - a.testsTaken;
        });

        res.json(leaderboard.slice(0, 50));
    } catch (e) {
        console.error('GET /api/leaderboard error:', e.message);
        res.json([]);
    }
});

// 14. OCR: AI-Powered Question Structuring (Gemini API)
app.post('/api/ocr/process', expensiveLimiter, async (req, res) => {
    try {
        const { rawText } = req.body;
        if (!rawText || rawText.trim().length < 20) {
            return res.status(400).json({ success: false, message: 'Text is too short to process.' });
        }

        // Gemini API Key
        const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

        const prompt = `You are an expert at reading OCR-extracted text from handwritten Indian exam question papers.

The following text was extracted via OCR from a handwritten question paper. It may contain Hindi (Devanagari), English, or Hinglish (Hindi written in English/Roman script). The OCR may have errors, misspellings, or garbled characters.

Your task:
1. Identify each MCQ question from the text.
2. For each question, extract: the question text, 4 options (a, b, c, d), and the correct answer.
3. If the correct answer is marked in the original text (like a tick, star, underline, or any indicator), use that. If not clearly marked, make your best educated guess based on the subject matter.
4. Clean up OCR artifacts, fix obvious spelling errors, and make the text readable.
5. If a question is in Hindi/Devanagari, keep it in Hindi. If in English, keep in English. If Hinglish, keep as Hinglish.

IMPORTANT: Return ONLY a valid JSON array. No explanations, no markdown, no code fences. Just the raw JSON array.

JSON Schema for each question:
{"q": "question text", "a": "option A text", "b": "option B text", "c": "option C text", "d": "option D text", "correct": "a"}

The "correct" field must be one of: "a", "b", "c", or "d" (lowercase).

Here is the OCR-extracted text:
---
${rawText.substring(0, 15000)}
---

Return the JSON array now:`;

        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`;

        const geminiRes = await fetch(geminiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: {
                    temperature: 0.2,
                    maxOutputTokens: 8192
                }
            })
        });

        if (!geminiRes.ok) {
            const errText = await geminiRes.text();
            console.error('Gemini API error:', geminiRes.status, errText);
            return res.status(500).json({ success: false, message: 'Gemini API returned error: ' + geminiRes.status });
        }

        const geminiData = await geminiRes.json();

        // Extract text from Gemini response
        let aiText = '';
        if (geminiData.candidates && geminiData.candidates[0] && geminiData.candidates[0].content) {
            aiText = geminiData.candidates[0].content.parts.map(p => p.text).join('');
        }

        if (!aiText) {
            return res.status(500).json({ success: false, message: 'Gemini returned empty response.' });
        }

        // Extract JSON array from AI response (handle markdown code fences)
        let jsonStr = aiText.trim();
        // Remove markdown code fences if present
        jsonStr = jsonStr.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '');
        // Find the JSON array
        const arrayStart = jsonStr.indexOf('[');
        const arrayEnd = jsonStr.lastIndexOf(']');
        if (arrayStart !== -1 && arrayEnd !== -1) {
            jsonStr = jsonStr.substring(arrayStart, arrayEnd + 1);
        }

        let questions;
        try {
            questions = JSON.parse(jsonStr);
        } catch (parseErr) {
            console.error('JSON parse error:', parseErr.message);
            console.error('Raw AI output:', aiText.substring(0, 500));
            return res.status(500).json({ success: false, message: 'AI output could not be parsed as JSON. Try again or edit the raw text.' });
        }

        if (!Array.isArray(questions) || questions.length === 0) {
            return res.status(400).json({ success: false, message: 'No questions could be extracted from the text.' });
        }

        // Validate and clean each question
        questions = questions.filter(q => q.q && q.a && q.b && q.c && q.d && q.correct);
        questions.forEach(q => {
            q.correct = String(q.correct).toLowerCase();
            if (!['a', 'b', 'c', 'd'].includes(q.correct)) {
                q.correct = 'a'; // fallback
            }
        });

        res.json({ success: true, questions, count: questions.length });
    } catch (e) {
        console.error('POST /api/ocr/process error:', e.message);
        res.status(500).json({ success: false, message: 'Server error during AI processing.' });
    }
});

// === PERMANENT QUESTION BANK API ===

// Get all stored questions (optional ?topic= filter)
app.get('/api/questions', requireAdmin, async (req, res) => {
    try {
        let query = req.adminDb.from('questions').select('*').order('created_at', { ascending: false });
        if (req.query.topic) {
            query = query.eq('topic', String(req.query.topic).trim());
        }
        const { data, error } = await query;
        if (error) {
            return res.status(500).json({ success: false, message: 'Database error: ' + error.message });
        }
        res.json({ success: true, count: (data || []).length, questions: data || [] });
    } catch (e) {
        console.error('GET /api/questions error:', e.message);
        res.status(500).json({ success: false, message: 'Server error.' });
    }
});

// Extract MCQ questions from uploaded PDF/DOCX/Image/TXT using free Python extractor
app.post('/api/questions/extract', expensiveLimiter, requireAdmin, async (req, res) => {
    let tmpPath = null;
    try {
        const { fileName, fileBase64, topic, lang } = req.body;
        if (!fileName || !fileBase64) {
            return res.status(400).json({ success: false, message: 'fileName and fileBase64 are required.' });
        }

        const ext = path.extname(String(fileName)).toLowerCase();
        const allowed = new Set(['.pdf', '.docx', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.txt']);
        if (!allowed.has(ext)) {
            return res.status(400).json({ success: false, message: `Unsupported file type: ${ext}` });
        }

        // If hosted on Render (or any external Python service), forward request there
        if (process.env.PYTHON_EXTRACTOR_URL) {
            const remoteUrl = process.env.PYTHON_EXTRACTOR_URL.replace(/\/+$/, '') + '/extract';
            const remoteRes = await fetch(remoteUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fileName, fileBase64, topic, lang })
            });
            const remoteData = await remoteRes.json();
            return res.status(remoteRes.status).json(remoteData);
        }

        const base64Data = String(fileBase64).includes(',') ? String(fileBase64).split(',')[1] : String(fileBase64);
        const buffer = Buffer.from(base64Data, 'base64');
        const safeName = `qna_extract_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
        tmpPath = path.join(os.tmpdir(), safeName);
        fs.writeFileSync(tmpPath, buffer);

        const scriptPath = path.join(__dirname, 'python-extractor', 'extract_questions.py');
        const args = [scriptPath, tmpPath, '--topic', String(topic || 'General').slice(0, 80), '--lang', String(lang || 'eng').slice(0, 20)];
        const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';

        const output = await new Promise((resolve, reject) => {
            execFile(pythonCmd, args, { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
                if (err) return reject(new Error(stdout || stderr || err.message));
                resolve(stdout);
            });
        });

        const parsed = JSON.parse(output);
        if (!parsed.success) {
            return res.status(400).json({ success: false, message: parsed.message || 'Extraction failed.' });
        }
        // Restore original filename on extracted questions
        const questions = (parsed.questions || []).map(q => ({ ...q, source_file: path.basename(String(fileName)) }));
        res.json({ success: true, count: questions.length, source_type: parsed.source_type, raw_text_preview: parsed.raw_text_preview, questions });
    } catch (e) {
        let msg = e.message || 'Extraction failed.';
        try {
            const j = JSON.parse(msg);
            if (j.message) msg = j.message;
        } catch (_) {}
        console.error('POST /api/questions/extract error:', msg);
        res.status(500).json({ success: false, message: msg });
    } finally {
        if (tmpPath && fs.existsSync(tmpPath)) {
            try { fs.unlinkSync(tmpPath); } catch (_) {}
        }
    }
});

// Bulk save questions permanently into Supabase
app.post('/api/questions/bulk', requireAdmin, async (req, res) => {
    try {
        const { questions } = req.body;
        if (!Array.isArray(questions) || questions.length === 0) {
            return res.status(400).json({ success: false, message: 'Provide a non-empty questions array.' });
        }

        const rows = questions
            .map(q => ({
                topic: String(q.topic || 'General').trim().substring(0, 100),
                difficulty: String(q.difficulty || 'medium').trim().toLowerCase(),
                language: String(q.language || 'en').trim().substring(0, 10),
                question_text: String(q.question_text || q.q || '').trim(),
                option_a: String(q.option_a || q.a || '').trim(),
                option_b: String(q.option_b || q.b || '').trim(),
                option_c: String(q.option_c || q.c || '').trim(),
                option_d: String(q.option_d || q.d || '').trim(),
                correct_option: String(q.correct_option || q.correct || 'a').trim().toLowerCase().replace(/[^abcd]/g, '').slice(0, 1) || 'a',
                source_file: q.source_file ? String(q.source_file).substring(0, 200) : null,
                source_type: q.source_type ? String(q.source_type).substring(0, 20) : 'manual'
            }))
            .filter(r => r.question_text && r.option_a && r.option_b && r.option_c && r.option_d);

        if (rows.length === 0) {
            return res.status(400).json({ success: false, message: 'No valid questions found to save.' });
        }

        // Deduplicate against existing database questions AND within this batch
        const normalizeQ = (text) => String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const { data: existingRows, error: existingError } = await req.adminDb.from('questions').select('question_text');
        if (existingError) throw existingError;
        const seen = new Set((existingRows || []).map(r => normalizeQ(r.question_text)));

        const uniqueRows = [];
        let skippedDuplicates = 0;
        for (const row of rows) {
            const key = normalizeQ(row.question_text);
            if (!key || seen.has(key)) {
                skippedDuplicates++;
                continue;
            }
            seen.add(key);
            uniqueRows.push(row);
        }

        if (uniqueRows.length === 0) {
            return res.json({
                success: true,
                inserted: 0,
                skippedDuplicates,
                questions: [],
                message: `All ${skippedDuplicates} question(s) already exist in the Question Bank.`
            });
        }

        const { data, error } = await req.adminDb.from('questions').insert(uniqueRows).select();
        if (error) {
            return res.status(500).json({ success: false, message: 'Database error: ' + error.message });
        }

        res.json({
            success: true,
            inserted: (data || []).length,
            skippedDuplicates,
            questions: data || []
        });
    } catch (e) {
        console.error('POST /api/questions/bulk error:', e.message);
        res.status(500).json({ success: false, message: 'Server error.' });
    }
});

// Delete a stored question by ID
app.delete('/api/questions/:id', requireAdmin, async (req, res) => {
    try {
        const { error } = await req.adminDb.from('questions').delete().eq('id', req.params.id);
        if (error) {
            return res.status(500).json({ success: false, message: 'Database error: ' + error.message });
        }
        res.json({ success: true });
    } catch (e) {
        console.error('DELETE /api/questions/:id error:', e.message);
        res.status(500).json({ success: false, message: 'Server error.' });
    }
});

app.post('/api/send-notification', requireAdmin, async (req, res) => {
    const rawCreds = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!rawCreds) return res.status(503).json({ success: false, message: 'Push notifications are not configured.' });
    let credentials;
    try { credentials = JSON.parse(rawCreds); }
    catch (_) { return res.status(500).json({ success: false, message: 'Push notification credentials are invalid.' }); }

    const title = String(req.body.title || '').trim().slice(0, 120);
    const message = String(req.body.message || '').trim().slice(0, 2000);
    const tokens = [...new Set((Array.isArray(req.body.fcm_tokens) ? req.body.fcm_tokens : []).filter(t => typeof t === 'string' && t.length >= 20 && t.length <= 4096))].slice(0, 500);
    if (!title || !message || tokens.length === 0) return res.status(400).json({ success: false, message: 'A title, message, and valid device token are required.' });
    try {
        const auth = new GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });
        const client = await auth.getClient();
        const { token } = await client.getAccessToken();
        let successCount = 0;
        let failureCount = 0;
        for (const deviceToken of tokens) {
            const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(credentials.project_id)}/messages:send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({
                    message: {
                        token: deviceToken,
                        notification: { title, body: message },
                        android: { notification: { sound: 'default', priority: 'high' } },
                        apns: { payload: { aps: { sound: 'default' } } }
                    }
                })
            });
            if (response.ok) successCount++;
            else failureCount++;
        }
        return res.json({ success: true, successCount, failureCount });
    } catch (error) {
        console.error('Push notification failed:', error.message);
        return res.status(502).json({ success: false, message: 'Push delivery failed.' });
    }
});

// Serve frontend
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Global error handler — prevents server crash on unhandled route errors
app.use((err, req, res, next) => {
    console.error('Unhandled error:', err.message);
    res.status(500).json({ success: false, message: 'Internal server error.' });
});

// --- AUTO-ARCHIVE BACKGROUND JOB ---
// Runs every 1 minute to check for tests that have been active for > 5 hours
setInterval(async () => {
    try {
        const { data: tests, error } = await supabase.from('tests').select('*');
        if (error || !tests) return;

        const now = Date.now();
        const FIVE_HOURS = 5 * 60 * 60 * 1000;

        for (const t of tests) {
            if (t.data && t.data.isActive !== 'archived') {
                const createdAt = t.data.createdAt ? new Date(t.data.createdAt).getTime() : 0;
                if (createdAt && (now - createdAt > FIVE_HOURS)) {
                    t.data.isActive = 'archived';
                    await supabase.from('tests').update({ data: t.data }).eq('code', t.code);
                    console.log(`[Auto-Archive] Test ${t.code} archived after 5 hours.`);
                }
            }
        }
    } catch (err) {
        console.error('[Auto-Archive] Error:', err.message);
    }
}, 60 * 1000).unref();

if (process.env.NODE_ENV !== 'production') {
    server.listen(PORT, () => {
        console.log(`Server running at http://localhost:${PORT}`);
    });
}
module.exports = app;
