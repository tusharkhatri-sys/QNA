const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL ||= 'http://127.0.0.1:1';
process.env.SUPABASE_ANON_KEY ||= 'test-anon-key';
process.env.STUDENT_SESSION_SECRET ||= 'test-only-student-session-secret';

const app = require('../server');
let server;
let origin;

before(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

test('admin trainee list rejects unauthenticated requests', async () => {
    const response = await fetch(`${origin}/api/students`);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).success, false);
});

test('admin question list rejects unauthenticated requests', async () => {
    const response = await fetch(`${origin}/api/questions`);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).success, false);
});

test('trainee registration rejects unauthenticated requests before database access', async () => {
    const response = await fetch(`${origin}/api/students/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Test Candidate', regNo: 'TEST001', dob: '2008-02-28' })
    });
    assert.equal(response.status, 401);
});

test('exam submission requires a valid student session', async () => {
    const response = await fetch(`${origin}/api/tests/ABC123/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentEmail: 'candidate@example.invalid', answers: [{ questionId: 'legacy:0', answerText: 'A', options: ['A'] }] })
    });
    assert.equal(response.status, 403);
});

test('invalid exam code is rejected', async () => {
    const response = await fetch(`${origin}/api/tests/!!!/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer invalid' },
        body: JSON.stringify({ answers: [] })
    });
    assert.equal(response.status, 403);
});

test('website cannot obtain an exam session through student login', async () => {
    const response = await fetch(`${origin}/api/students/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ regNo: 'SYNTHETIC-001', dob: '2008-01-01' })
    });
    assert.equal(response.status, 403);
});

test('website cannot retrieve exam questions', async () => {
    const response = await fetch(`${origin}/api/tests/ABC123`);
    assert.equal(response.status, 403);
});

test('website cannot verify an exam or submit answers', async () => {
    const verification = await fetch(`${origin}/api/exams/verify`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'synthetic@example.invalid', code: 'ABC123' })
    });
    const submission = await fetch(`${origin}/api/tests/ABC123/submit`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ questionId: 'legacy:0', answerText: 'A' }] })
    });
    assert.equal(verification.status, 403);
    assert.equal(submission.status, 403);
});

test('website cannot use exam status or autosave APIs', async () => {
    const status = await fetch(`${origin}/api/tests/ABC123/status`);
    const progress = await fetch(`${origin}/api/tests/ABC123/progress`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answered: 1, total: 1 })
    });
    assert.equal(status.status, 403);
    assert.equal(progress.status, 403);
});

test('student history denies unauthenticated and cross-student requests', async () => {
    const unauthenticated = await fetch(`${origin}/api/students/student-b@example.invalid/history`);
    assert.equal(unauthenticated.status, 401);

    const crypto = require('node:crypto');
    const payload = Buffer.from(JSON.stringify({ id: 'synthetic-a', email: 'student-a@example.invalid', name: 'Student A', exp: Date.now() + 60_000 })).toString('base64url');
    const signature = crypto.createHmac('sha256', process.env.STUDENT_SESSION_SECRET).update(payload).digest('base64url');
    const crossStudent = await fetch(`${origin}/api/students/student-b@example.invalid/history`, {
        headers: { authorization: `Bearer ${payload}.${signature}` }
    });
    assert.equal(crossStudent.status, 403);
});

test('Windows workflow builds on Windows and uploads an artifact without publishing a release', () => {
    const fs = require('node:fs');
    const workflow = fs.readFileSync(require('node:path').join(__dirname, '..', '.github', 'workflows', 'build-exe.yml'), 'utf8');
    assert.match(workflow, /runs-on:\s*windows-latest/);
    assert.match(workflow, /npm ci/);
    assert.match(workflow, /actions\/upload-artifact@v4/);
    assert.match(workflow, /--publish never/);
    assert.doesNotMatch(workflow, /action-gh-release/);
});
