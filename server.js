const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { createClient } = require('@supabase/supabase-js');

const http = require('http');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

app.use(cors());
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

app.use('/api/', apiLimiter);
app.use('/api/students/login', authLimiter);
app.use('/api/students/register', authLimiter);

app.use(express.static(path.join(__dirname, 'public')));

// Load .env locally in Node 20.12+ / 24+ (Vercel injects env vars directly)
if (typeof process.loadEnvFile === 'function') {
    try { process.loadEnvFile(); } catch (_) {}
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    console.warn('[WARN] SUPABASE_URL or SUPABASE_ANON_KEY is not set in environment variables.');
}
const supabase = createClient(SUPABASE_URL || '', SUPABASE_ANON_KEY || '');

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
app.post('/api/tests', async (req, res) => {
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

        const { error } = await supabase.from('tests').insert({ code, data: newTest });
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
        const { data, error } = await supabase.from('tests').select('data');
        if (error || !data) return res.json([]);
        const testsList = data.map(row => row.data).filter(Boolean);
        res.json(testsList.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));
    } catch (e) {
        console.error('GET /api/tests error:', e.message);
        res.json([]);
    }
});

// 3. Join a test (Student)
app.get('/api/tests/:code', async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).json({ success: false, message: 'Invalid code.' });

        const studentEmail = String(req.query.email || '').trim().toLowerCase();

        const { data, error } = await supabase.from('tests').select('data').eq('code', code).single();

        if (data && data.data) {
            if (data.data.isActive === false) return res.status(403).json({ success: false, message: 'This test has been ended by the Admin.' });

            // Check if student already submitted this test
            if (studentEmail && data.data.students && data.data.students.length > 0) {
                const alreadySubmitted = data.data.students.find(s =>
                    s.studentEmail && s.studentEmail.toLowerCase() === studentEmail
                );
                if (alreadySubmitted) {
                    return res.status(403).json({ success: false, message: 'You have already taken this test. Each student can only attempt a test once.' });
                }
            }

            const testData = {
                code: data.data.code,
                name: data.data.name,
                duration: data.data.duration,
                topicConfig: data.data.topicConfig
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

// 4. Update test progress (Student)
app.post('/api/tests/:code/progress', async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).end();

        let { studentName, answered, total } = req.body;
        studentName = escapeHTML(studentName || 'Unknown').substring(0, 50);
        answered = Math.max(0, parseInt(answered) || 0);
        total = Math.max(1, parseInt(total) || 1);

        const { data } = await supabase.from('tests').select('data').eq('code', code).single();

        if (data && data.data) {
            let testObj = data.data;
            if (!testObj.liveStudents) testObj.liveStudents = {};

            testObj.liveStudents[studentName] = {
                answered,
                total,
                lastUpdated: new Date().toISOString()
            };

            await supabase.from('tests').update({ data: testObj }).eq('code', code);
            res.json({ success: true });
        } else {
            res.status(404).json({ success: false, message: 'Test not found.' });
        }
    } catch (e) {
        console.error('POST /api/tests/:code/progress error:', e.message);
        res.status(500).json({ success: false });
    }
});

// 5. Submit test results (Student)
app.post('/api/tests/:code/submit', async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).end();

        let { studentName, studentEmail, score, total, detailedResults } = req.body;
        studentName = escapeHTML(studentName || 'Unknown').substring(0, 50);
        // DO NOT escape email — it must match raw email stored in students table
        studentEmail = String(studentEmail || '').substring(0, 100).trim();
        score = Math.max(0, parseInt(score) || 0);
        total = Math.max(1, parseInt(total) || 1);

        const { data } = await supabase.from('tests').select('data').eq('code', code).single();

        if (data && data.data) {
            let testObj = data.data;
            if (!testObj.students) testObj.students = [];
            if (!testObj.liveStudents) testObj.liveStudents = {};

            testObj.students.push({
                studentName,
                studentEmail,
                score,
                total,
                detailedResults: Array.isArray(detailedResults) ? detailedResults : [],
                submittedAt: new Date().toISOString()
            });
            delete testObj.liveStudents[studentName];

            await supabase.from('tests').update({ data: testObj }).eq('code', code);
            res.json({ success: true, message: 'Results submitted successfully!' });
        } else {
            res.status(404).json({ success: false, message: 'Test not found.' });
        }
    } catch (e) {
        console.error('POST /api/tests/:code/submit error:', e.message);
        res.status(500).json({ success: false, message: 'Server error during submission.' });
    }
});

// 6. Register Trainee (Admin Only — Reg No + DOB, no email/password)
app.post('/api/students/register', async (req, res) => {
    try {
        let { name, regNo, dob, trade, session } = req.body;
        name = escapeHTML(String(name || '')).trim().substring(0, 80);
        regNo = String(regNo || '').trim().toUpperCase().replace(/[^A-Z0-9\-\/_]/g, '').substring(0, 40);
        dob = String(dob || '').trim().substring(0, 20); // YYYY-MM-DD
        trade = String(trade || 'CSA').trim().substring(0, 50);

        if (!name || !regNo || !dob) {
            return res.status(400).json({ success: false, message: 'Name, Registration Number, and Date of Birth are required.' });
        }

        const key = regNo.toLowerCase();

        // Check duplicate Registration Number
        const { data: existing } = await supabase.from('students').select('id').eq('email', key).maybeSingle();
        if (existing) {
            return res.status(400).json({ success: false, message: `Registration Number "${regNo}" is already registered.` });
        }

        // Resolve session
        let assignedSession = session ? String(session).trim().substring(0, 50) : '';
        if (!assignedSession) {
            const { data: activeSession } = await supabase
                .from('sessions')
                .select('name')
                .eq('is_active', true)
                .maybeSingle();
            assignedSession = activeSession?.name || '2026-2027';
        }

        const newStudent = {
            name,
            email: key,          // stored uniquely for lookup & test attempt tracking
            password: dob,       // DOB stored as YYYY-MM-DD for quick verification
            session: assignedSession,
            metadata: { reg_no: regNo, dob, trade }
        };

        const { data, error } = await supabase.from('students').insert([newStudent]).select().single();
        if (error) return res.status(500).json({ success: false, message: error.message });

        res.json({ success: true, student: data, message: 'Trainee registered successfully!' });
    } catch (e) {
        console.error('POST /api/students/register error:', e.message);
        res.status(500).json({ success: false, message: 'Server error during registration.' });
    }
});

// 7. Trainee Exam Entry (Reg No + DOB)
app.post('/api/students/login', async (req, res) => {
    try {
        const regNo = String(req.body.regNo || req.body.email || '').trim().toUpperCase().replace(/[^A-Z0-9\-\/_]/g, '').substring(0, 40);
        const dob = String(req.body.dob || req.body.password || '').trim().substring(0, 20);

        if (!regNo || !dob) {
            return res.status(400).json({ success: false, message: 'Registration Number and Date of Birth are required.' });
        }

        const key = regNo.toLowerCase();
        const { data, error } = await supabase.from('students')
            .select('id, name, email, password, session, metadata, created_at')
            .eq('email', key)
            .maybeSingle();

        if (error || !data) {
            return res.status(401).json({ success: false, message: 'Registration Number not found. Please contact your Admin.' });
        }

        const storedDob = (data.metadata && data.metadata.dob) || data.password || '';
        if (storedDob !== dob) {
            return res.status(401).json({ success: false, message: 'Date of Birth does not match this Registration Number.' });
        }

        res.json({
            success: true,
            student: {
                id: data.id,
                name: data.name,
                regNo: (data.metadata && data.metadata.reg_no) || regNo,
                email: data.email,
                dob: storedDob,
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
app.get('/api/students', async (req, res) => {
    try {
        const { data, error } = await supabase.from('students').select('*').order('created_at', { ascending: false });
        if (error) return res.status(500).json([]);
        res.json(data || []);
    } catch (e) {
        console.error('GET /api/students error:', e.message);
        res.json([]);
    }
});

// 9. Admin Delete Student
app.delete('/api/students/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!id || id.length > 50) return res.status(400).json({ success: false });
        const { error } = await supabase.from('students').delete().eq('id', id);
        if (error) return res.status(500).json({ success: false });
        res.json({ success: true });
    } catch (e) {
        console.error('DELETE /api/students/:id error:', e.message);
        res.status(500).json({ success: false });
    }
});

// 10. Student Test History & Analytics
app.get('/api/students/:email/history', async (req, res) => {
    try {
        const email = decodeURIComponent(req.params.email).trim().toLowerCase();
        const { data, error } = await supabase.from('tests').select('data');
        if (error || !data) return res.json([]);

        let history = [];
        data.forEach(row => {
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
app.post('/api/tests/:code/status', async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).json({ success: false });
        const { isActive } = req.body;

        const { data } = await supabase.from('tests').select('data').eq('code', code).single();
        if (data && data.data) {
            let testObj = data.data;
            testObj.isActive = !!isActive;
            await supabase.from('tests').update({ data: testObj }).eq('code', code);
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
app.delete('/api/tests/:code', async (req, res) => {
    try {
        const code = sanitizeCode(req.params.code);
        if (!code) return res.status(400).json({ success: false });
        const { error } = await supabase.from('tests').delete().eq('code', code);
        res.json({ success: !error });
    } catch (e) {
        console.error('DELETE /api/tests/:code error:', e.message);
        res.status(500).json({ success: false });
    }
});

// 13. Global Leaderboard (Accuracy-based: Average % across all tests)
app.get('/api/leaderboard', async (req, res) => {
    try {
        const { data, error } = await supabase.from('tests').select('data');
        if (error || !data) return res.json([]);

        let studentScores = {};
        data.forEach(row => {
            if (row.data && row.data.students) {
                row.data.students.forEach(s => {
                    if (!s.studentEmail) return;
                    const emailKey = s.studentEmail.toLowerCase();
                    const studentScore = parseInt(s.score) || 0;
                    const studentTotal = parseInt(s.total) || 1;
                    if (!studentScores[emailKey]) {
                        studentScores[emailKey] = {
                            name: s.studentName,
                            email: emailKey,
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
            ...s,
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
app.post('/api/ocr/process', async (req, res) => {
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
app.get('/api/questions', async (req, res) => {
    try {
        let query = supabase.from('questions').select('*').order('created_at', { ascending: false });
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
app.post('/api/questions/extract', async (req, res) => {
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
app.post('/api/questions/bulk', async (req, res) => {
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
        const { data: existingRows } = await supabase.from('questions').select('question_text');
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

        const { data, error } = await supabase.from('questions').insert(uniqueRows).select();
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
app.delete('/api/questions/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('questions').delete().eq('id', req.params.id);
        if (error) {
            return res.status(500).json({ success: false, message: 'Database error: ' + error.message });
        }
        res.json({ success: true });
    } catch (e) {
        console.error('DELETE /api/questions/:id error:', e.message);
        res.status(500).json({ success: false, message: 'Server error.' });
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
}, 60 * 1000);

if (process.env.NODE_ENV !== 'production') {
    server.listen(PORT, () => {
        console.log(`Server running at http://localhost:${PORT}`);
    });
}
module.exports = app;
