let testData = null;
try {
    const rawData = localStorage.getItem('activeTest');
    if (rawData) testData = JSON.parse(rawData);
} catch (e) {
    console.error("Corrupted activeTest in localStorage", e);
    localStorage.removeItem('activeTest');
    window.location.href = 'student-dashboard.html';
}

const studentName = localStorage.getItem('activeTestStudentName');
const student = getLoggedInStudent();
let currentQuiz = [];
let currentIndex = 0;
let userAnswers = {};
let visitedQuestions = new Set();
let markedQuestions = new Set();
let score = 0;
let timeRemaining = 0;
let liveTestTimer = null;
let isSubmitting = false;
let offlineBuffer = false;
let currentTestEndTime = 0;

// === 1. MOBILE WEBVIEW ANTI-BACK-SWIPE ===
history.pushState(null, null, location.href);
window.onpopstate = function () {
    history.pushState(null, null, location.href);
};

// === 2. LOCAL REFRESH IMMUNITY (AUTO-SAVE STATE) ===
function saveExamState() {
    if (!testData) return;
    const state = {
        currentQuiz,
        userAnswers,
        visitedQuestions: Array.from(visitedQuestions),
        markedQuestions: Array.from(markedQuestions),
        testEndTime: currentTestEndTime,
    };
    localStorage.setItem(`exam_state_${testData.code}`, JSON.stringify(state));
}

window.addEventListener('online', async () => {
    if (offlineBuffer && testData && !isSubmitting) {
        console.log('Network restored. Syncing offline buffer...');
        debouncedReportLiveProgress();
        offlineBuffer = false;
    }
});

if (!testData && !localStorage.getItem('practiceMode')) {
    window.location.href = 'student-dashboard.html';
}

// --- Custom Non-Blocking Modal ---
function showCustomModal(title, message, isConfirm = false, onConfirm = null, onCancel = null) {
    const overlay = document.getElementById('custom-modal-overlay');
    const titleEl = document.getElementById('custom-modal-title');
    const msgEl = document.getElementById('custom-modal-message');
    const btnConfirm = document.getElementById('custom-modal-confirm');
    const btnCancel = document.getElementById('custom-modal-cancel');

    titleEl.textContent = title;
    msgEl.textContent = message;
    
    if (isConfirm) {
        btnCancel.style.display = 'block';
    } else {
        btnCancel.style.display = 'none';
    }

    // Cleanup old listeners
    const newConfirm = btnConfirm.cloneNode(true);
    const newCancel = btnCancel.cloneNode(true);
    btnConfirm.parentNode.replaceChild(newConfirm, btnConfirm);
    btnCancel.parentNode.replaceChild(newCancel, btnCancel);

    newConfirm.onclick = () => {
        overlay.style.display = 'none';
        if (onConfirm) onConfirm();
    };

    newCancel.onclick = () => {
        overlay.style.display = 'none';
        if (onCancel) onCancel();
    };

    overlay.style.display = 'flex';
}

// Utility: Fisher-Yates Shuffle
function shuffleArray(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// Utility: Debounce for API calls
function debounce(func, timeout = 1000) {
    let timer;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => { func.apply(this, args); }, timeout);
    };
}

function initQuiz() {
    showCustomModal(
        "Fullscreen Required",
        "To ensure a distraction-free environment, this examination must be taken in Full Screen mode. Click below to enter Full Screen and start the exam.",
        false,
        async () => {
            try {
                if (document.documentElement.requestFullscreen) {
                    await document.documentElement.requestFullscreen();
                } else if (document.documentElement.webkitRequestFullscreen) {
                    await document.documentElement.webkitRequestFullscreen();
                } else if (document.documentElement.msRequestFullscreen) {
                    await document.documentElement.msRequestFullscreen();
                }
            } catch (err) {
                console.warn("Fullscreen request failed:", err);
            }
            
            // Revert button text for future modals
            const btnConfirm = document.getElementById('custom-modal-confirm');
            if (btnConfirm) btnConfirm.textContent = "Acknowledge";

            if (testData) {
                initLiveTest();
            } else {
                initPracticeMode();
            }
        }
    );
    
    const btnConfirm = document.getElementById('custom-modal-confirm');
    if (btnConfirm) btnConfirm.textContent = "Enter Full Screen & Start";
}

function initLiveTest() {
    document.getElementById('quiz-topic-name').textContent = testData.name || 'Untitled Test';
    
    const savedStateRaw = localStorage.getItem(`exam_state_${testData.code}`);
    if (savedStateRaw) {
        // HYDRATE (Refresh Immunity)
        const state = JSON.parse(savedStateRaw);
        currentQuiz = state.currentQuiz;
        userAnswers = state.userAnswers;
        visitedQuestions = new Set(state.visitedQuestions || []);
        markedQuestions = new Set(state.markedQuestions || []);
        currentTestEndTime = state.testEndTime;
        
        timeRemaining = Math.max(0, Math.round((currentTestEndTime - Date.now()) / 1000));
        console.log('[Live Engine] Hydrated state from LocalStorage.');
    } else {
        // FRESH START
        if (Array.isArray(testData.questions)) {
            currentQuiz = [...testData.questions];
        } else if (testData.isRandomMix) {
            let allPool = QUESTIONS_DATA.flatMap(tObj => tObj.questions);
            currentQuiz = shuffleArray(allPool).slice(0, testData.randomTotal || 50);
        } else {
            const config = testData.topicConfig || {};
            for (const [topicName, val] of Object.entries(config)) {
                const tObj = QUESTIONS_DATA.find(t => t.topic === topicName);
                if (tObj) {
                    if (typeof val === 'object' && val.mode === 'manual') {
                        let selectedQuestions = val.indices.map(i => tObj.questions[i]).filter(Boolean);
                        currentQuiz = currentQuiz.concat(selectedQuestions);
                    } else {
                        const count = typeof val === 'number' ? val : 0;
                        let pool = shuffleArray([...tObj.questions]);
                        currentQuiz = currentQuiz.concat(pool.slice(0, count));
                    }
                }
            }
            shuffleArray(currentQuiz);
        }

        if (currentQuiz.length === 0) {
            showCustomModal('Exam Unavailable', 'The administrator has not attached a usable question set to this assessment. Please contact them.', false, () => window.location.replace('student-dashboard.html'));
            return;
        }
        
        // ANTI-CHEAT: Randomize Option Order for each student
        currentQuiz = currentQuiz.map(orig => {
            const q = JSON.parse(JSON.stringify(orig));
            let opts = q.o.map((text, idx) => ({ text, idx, hiText: q.o_hi ? q.o_hi[idx] : null }));
            shuffleArray(opts);
            
            q.o = opts.map(o => o.text);
            if (q.o_hi) q.o_hi = opts.map(o => o.hiText);
            if (Number.isInteger(orig.a)) q.a = opts.findIndex(o => o.idx === orig.a);
            else delete q.a;
            return q;
        });
        
        timeRemaining = (testData.duration || 60) * 60;
        currentTestEndTime = Date.now() + (timeRemaining * 1000);
        saveExamState();
    }
    
    updateTimerDisplay();
    liveTestTimer = setInterval(() => {
        timeRemaining = Math.round((currentTestEndTime - Date.now()) / 1000);
        
        if (timeRemaining <= 0) {
            timeRemaining = 0;
            clearInterval(liveTestTimer);
            updateTimerDisplay();
            showCustomModal("Time's Up!", "Your test will be auto-submitted.", false, () => {
                submitQuiz(true);
            });
            // Force submit in background in case they don't click OK
            setTimeout(() => submitQuiz(true), 2000);
        } else {
            updateTimerDisplay();
        }
    }, 1000);

    // Poll a narrow status response rather than subscribing to a row containing every result.
    if (window.studentStatusTimer) clearInterval(window.studentStatusTimer);
    window.studentStatusTimer = setInterval(async () => {
        try {
            const email = student ? student.email : '';
            const response = await fetch(`/api/tests/${encodeURIComponent(testData.code)}/status`, {
                headers: { Authorization: `Bearer ${student?.accessToken || ''}` }
            });
            if (!response.ok) return;
            const state = await response.json();
            if (state.forceClosed || !state.isActive) {
                clearInterval(window.studentStatusTimer);
                showCustomModal(state.forceClosed ? 'Force Closed' : 'Test Closed', 'The test has been closed by the administrator. Submitting your progress...', false, () => submitQuiz(true));
                setTimeout(() => submitQuiz(true), 2000);
                return;
            }
            const screen = document.getElementById('quiz-screen');
            if (screen) {
                screen.style.opacity = state.isOnHold ? '0.5' : '1';
                screen.style.pointerEvents = state.isOnHold ? 'none' : 'auto';
                let notice = document.getElementById('hold-alert-msg');
                if (state.isOnHold && !notice) {
                    notice = document.createElement('div');
                    notice.id = 'hold-alert-msg';
                    notice.textContent = 'TEST PAUSED BY ADMIN';
                    notice.style.cssText = 'color:var(--red);text-align:center;margin-top:20px;font-weight:bold';
                    screen.prepend(notice);
                } else if (!state.isOnHold && notice) notice.remove();
            }
        } catch (_) { /* Keep the exam usable through brief network interruptions. */ }
    }, 10000);
    renderQuestion();
    
    // Add student to live tracking immediately
    debouncedReportLiveProgress();
}

function initPracticeMode() {
    document.getElementById('quiz-timer').style.display = 'none';
    const endBtn = document.getElementById('end-practice-btn');
    if(endBtn) endBtn.style.display = 'block';
    
    currentQuiz = [];
    const mode = localStorage.getItem('practiceMode');
    
    if (mode === 'topic') {
        const selectedTopic = localStorage.getItem('practiceTopic');
        const count = parseInt(localStorage.getItem('practiceCount') || '50', 10);
        const tObj = QUESTIONS_DATA.find(t => t.topic === selectedTopic);
        if (tObj) {
            let pool = shuffleArray([...tObj.questions]);
            currentQuiz = pool.slice(0, count);
        }
    } else {
        const count = parseInt(localStorage.getItem('practiceCount') || '50', 10);
        QUESTIONS_DATA.forEach(t => currentQuiz = currentQuiz.concat(t.questions));
        currentQuiz = shuffleArray(currentQuiz).slice(0, count);
    }
    renderQuestion();
    // Practice mode: no live progress reporting needed

}

function updateTimerDisplay() {
    const mins = Math.floor(Math.max(0, timeRemaining) / 60);
    const secs = Math.max(0, timeRemaining) % 60;
    const timerEl = document.getElementById('quiz-timer');
    timerEl.textContent = `⏱️ ${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    if (timeRemaining < 60) timerEl.style.color = 'var(--red)';
}

function renderQuestion() {
    const qNumEl = document.getElementById('current-q-num');
    const totQEl = document.getElementById('total-q-num');
    const qTextEl = document.getElementById('question-text');
    const qTextHiEl = document.getElementById('question-text-hi');
    const grid = document.getElementById('options-grid');
    const prevBtn = document.getElementById('prev-btn');
    const nextBtn = document.getElementById('next-btn');
    const submitBtn = document.getElementById('submit-btn');

    if (!qTextEl || !grid) return; // Defensive check

    if (!currentQuiz || currentQuiz.length === 0) {
        qTextEl.textContent = 'Error: No questions found!';
        if (qTextHiEl) qTextHiEl.textContent = '';
        grid.innerHTML = '';
        return;
    }
    
    const q = currentQuiz[currentIndex];
    
    if (qNumEl) qNumEl.textContent = currentIndex + 1;
    if (totQEl) totQEl.textContent = currentQuiz.length;
    qTextEl.textContent = q.q;
    if (qTextHiEl) qTextHiEl.textContent = q.q_hi || '';
    
    grid.innerHTML = '';
    
    const letters = ['A', 'B', 'C', 'D'];
    q.o.forEach((opt, idx) => {
        const div = document.createElement('div');
        div.className = 'option-card';
        if (userAnswers[currentIndex] === idx) div.classList.add('selected');
        
        const hiText = (q.o_hi && q.o_hi[idx]) ? `<div style="font-size:0.85rem; color:var(--text-muted); margin-top:4px;">${escapeHTML(q.o_hi[idx])}</div>` : '';
        
        div.innerHTML = `
            <label class="option-label" style="width: 100%;">
                <input type="radio" name="q_option" value="${idx}" ${userAnswers[currentIndex] === idx ? 'checked' : ''} onchange="selectOption(${idx})">
                <div style="flex: 1;">
                    <div class="option-text" style="font-size: 15px; font-weight: bold;">${escapeHTML(opt)}</div>
                    ${hiText}
                </div>
            </label>
        `;
        grid.appendChild(div);
    });
    
    // Always render palette
    renderPalette();
    
    if (prevBtn) prevBtn.disabled = currentIndex === 0;
    
    if (currentIndex === currentQuiz.length - 1) {
        if (nextBtn) nextBtn.style.display = 'none';
        if (submitBtn) submitBtn.style.display = 'block';
    } else {
        if (nextBtn) nextBtn.style.display = 'block';
        if (submitBtn) submitBtn.style.display = 'none';
    }
}

function selectOption(idx) {
    if (isSubmitting) return;
    userAnswers[currentIndex] = idx;
    saveExamState();
    // Do NOT automatically go to next question in strict govt mode.
    renderQuestion(); 
    if(testData) debouncedReportLiveProgress();
}

function clearResponse() {
    if (isSubmitting) return;
    if (userAnswers[currentIndex] !== undefined) {
        delete userAnswers[currentIndex];
    }
    // FIX BUG-007: Correct selector — radio inputs use name="q_option" not "quiz-option"
    const optInputs = document.querySelectorAll('input[name="q_option"]');
    optInputs.forEach(input => input.checked = false);
    
    saveExamState();
    renderQuestion();
    if(testData) debouncedReportLiveProgress();
}

function toggleMarkForReview() {
    if (isSubmitting) return;
    
    // FIX BUG-008: Correct selector — radio inputs use name="q_option" not "quiz-option"
    const optInputs = document.querySelectorAll('input[name="q_option"]');
    optInputs.forEach(input => {
        if (input.checked) {
            userAnswers[currentIndex] = parseInt(input.value);
        }
    });
    
    if (markedQuestions.has(currentIndex)) {
        markedQuestions.delete(currentIndex);
    } else {
        markedQuestions.add(currentIndex);
    }
    
    saveExamState();
    nextQuestion(); // Govt portals usually auto-next on "Mark for Review & Next"
}

function jumpToQuestion(idx) {
    if (isSubmitting) return;
    visitedQuestions.add(currentIndex); // Mark previous as visited before jumping
    currentIndex = idx;
    renderQuestion();
}

function renderPalette() {
    const paletteGrid = document.getElementById('palette-grid');
    if (!paletteGrid) return;
    
    paletteGrid.innerHTML = '';
    for (let i = 0; i < currentQuiz.length; i++) {
        const btn = document.createElement('button');
        btn.className = 'palette-btn';
        btn.textContent = i + 1;
        
        // Determine status
        const isAnswered = userAnswers[i] !== undefined;
        const isMarked = markedQuestions.has(i);
        const isVisited = visitedQuestions.has(i);
        
        if (isMarked && isAnswered) {
            btn.classList.add('status-answered-marked');
        } else if (isMarked) {
            btn.classList.add('status-marked');
        } else if (isAnswered) {
            btn.classList.add('status-answered');
        } else {
            // Unanswered/Not Visited - uses default gray style from CSS
        }
        
        // Highlight current question
        if (i === currentIndex) {
            btn.style.boxShadow = '0 0 0 3px var(--primary-blue)';
            btn.style.transform = 'scale(1.1)';
        }
        
        btn.onclick = () => jumpToQuestion(i);
        paletteGrid.appendChild(btn);
    }
}

function nextQuestion() {
    // If it's answered, hitting Save & Next removes the mark (Govt spec)
    if (userAnswers[currentIndex] !== undefined && markedQuestions.has(currentIndex)) {
        markedQuestions.delete(currentIndex);
    }
    
    if (currentIndex < currentQuiz.length - 1) {
        visitedQuestions.add(currentIndex); // Mark as visited when leaving
        currentIndex++;
        saveExamState();
        renderQuestion();
    }
}

function prevQuestion() {
    if (currentIndex > 0) {
        visitedQuestions.add(currentIndex); // Mark as visited when leaving
        currentIndex--;
        saveExamState();
        renderQuestion();
    }
}

const debouncedReportLiveProgress = debounce(async () => {
    if (!testData || isSubmitting) return;
    if (!navigator.onLine) {
        offlineBuffer = true;
        return;
    }
    
    const answered = Object.keys(userAnswers).length;
    try {
        const response = await fetch(`/api/tests/${encodeURIComponent(testData.code)}/progress`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(student?.accessToken ? { Authorization: `Bearer ${student.accessToken}` } : {})
            },
            body: JSON.stringify({ studentName, studentEmail: student?.email || '', answered, total: currentQuiz.length })
        });
        if (!response.ok) throw new Error('Live progress request failed');
        offlineBuffer = false;
    } catch(e) { 
        console.error('Live progress sync failed:', e); 
        offlineBuffer = true;
    }
}, 1500);

function confirmEarlySubmit() {
    const answered = Object.keys(userAnswers).length;
    showCustomModal(
        "End Practice", 
        `You have attempted ${answered} out of ${currentQuiz.length} questions. Are you sure you want to end practice early?`,
        true, 
        () => submitQuiz(true)
    );
}

// Triggered by the new submit button in quiz.html
function triggerSubmitConfirmation() {
    if (isSubmitting) return;
    if (testData) {
        const answered = Object.keys(userAnswers).length;
        if (answered < currentQuiz.length) {
            showCustomModal(
                "Incomplete Test",
                `You have only answered ${answered} out of ${currentQuiz.length} questions. Are you sure you want to submit? Unanswered questions will be marked as incorrect.`,
                true,
                () => submitQuiz(true)
            );
            return;
        }
    }
    // If all answered or not testData, just confirm normally
    showCustomModal(
        "Confirm Submission",
        "Are you sure you want to submit your assessment?",
        true,
        () => submitQuiz(true)
    );
}

async function submitQuiz(force = false) {
    if (isSubmitting) return;
    isSubmitting = true;
    
    if (liveTestTimer) clearInterval(liveTestTimer);
    if (window.studentStatusTimer) clearInterval(window.studentStatusTimer);
    document.getElementById('submit-btn').textContent = 'Submitting...';
    document.getElementById('submit-btn').disabled = true;
    
    score = 0;
    const attempted = Object.keys(userAnswers).length;
    currentQuiz.forEach((q, idx) => {
        if (Number.isInteger(q.a) && userAnswers[idx] === q.a) score++;
    });

    if (testData) {
        const payload = {
            studentName, studentEmail: student ? student.email : '',
            answers: currentQuiz.map((q, idx) => ({
                questionId: q.qid,
                options: q.o,
                answerText: userAnswers[idx] !== undefined ? q.o[userAnswers[idx]] : null
            }))
        };
        
        let retries = 3;
        let success = false;
        while (retries > 0 && !success) {
            try {
                if (!navigator.onLine) throw new Error('Offline');
                
                const response = await fetch(`/api/tests/${encodeURIComponent(testData.code)}/submit`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(student?.accessToken ? { Authorization: `Bearer ${student.accessToken}` } : {})
                    },
                    body: JSON.stringify(payload)
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.message || 'Submission failed');
                score = result.score;
                payload.score = result.score;
                payload.total = result.total;
                payload.passed = result.passed;
                payload.percentScored = result.percentScored;
                payload.detailedResults = result.detailedResults;
                
                success = true;
            } catch(e) { 
                console.error('Test submission failed:', e);
                retries--;
                if (retries === 0) {
                    isSubmitting = false;
                    const submitBtnEl = document.getElementById('submit-btn');
                    if (submitBtnEl) {
                        submitBtnEl.textContent = 'Submit Test';
                        submitBtnEl.disabled = false;
                    }
                    
                    // Offline caching logic
                    const cacheKey = 'pendingSubmission_' + Date.now();
                    try {
                        localStorage.setItem(cacheKey, JSON.stringify({
                            testCode: testData.code,
                            payload: payload,
                            emailKey: student ? student.email : studentName
                        }));
                        offlineBuffer = true;
                    } catch(cacheErr) {
                        console.error('Failed to cache pending submission:', cacheErr);
                    }
                    
                    showCustomModal(
                        "Network Slow", 
                        "Network slow. Retrying in background... Your test is saved safely on your device.", 
                        false,
                        () => {
                            // Let the user exit safely. Background sync will handle it.
                            window.location.href = 'student-dashboard.html';
                        }
                    );
                    return; // Halt regular logic, modal handles redirect
                }
                await new Promise(r => setTimeout(r, 2000 + Math.random() * 500)); // wait before retry with jitter
            }
        }
    }
    
    const incorrect = currentQuiz.length - score;   // includes skipped/unanswered
    const unanswered = currentQuiz.length - attempted;
    localStorage.setItem('lastQuizResults', JSON.stringify({ 
        score, attempted, incorrect, unanswered, total: currentQuiz.length, isPractice: !testData,
        testCode: testData ? testData.code : null,
        duration: testData ? testData.duration : null,
        studentName: studentName || (student ? (student.full_name || student.name) : 'N/A'),
        studentEmail: student ? student.email : 'N/A'
    }));
    // Streak is local until it can be updated through an authenticated student API.
    if (student?.email) {
        const today = new Date().toISOString().slice(0, 10);
        const saved = JSON.parse(localStorage.getItem('qnaPracticeStreak') || '{}');
        if (saved.date !== today) {
            const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
            saved.count = saved.date === yesterday ? (saved.count || 0) + 1 : 1;
            saved.date = today;
            localStorage.setItem('qnaPracticeStreak', JSON.stringify(saved));
        }
    }

    if (testData) {
        localStorage.removeItem('activeTest');
        localStorage.removeItem('activeTestStudentName');
        localStorage.removeItem(`exam_state_${testData.code}`);
        
        window.location.replace('student-dashboard.html');
    } else {
        localStorage.removeItem('practiceMode');
        localStorage.removeItem('practiceTopic');
        window.location.replace('student-dashboard.html');
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initQuiz);
} else {
    initQuiz();
}

// Exam timing, authorization, answer validation and submission are enforced by the server.
// Duplicate system removed to prevent double-firing on every tab/window switch.

document.addEventListener('contextmenu', e => { if (testData) e.preventDefault(); });
document.addEventListener('copy', e => { if (testData) e.preventDefault(); });
document.addEventListener('paste', e => { if (testData) e.preventDefault(); });
document.addEventListener('keydown', e => {
    if (testData && (e.ctrlKey || e.metaKey)) {
        if (['c', 'v', 'x', 'p', 's'].includes(e.key.toLowerCase())) {
            e.preventDefault();
        }
    }
});
