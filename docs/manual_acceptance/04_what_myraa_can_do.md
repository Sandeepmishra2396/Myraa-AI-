# MYRAA — What Can MYRAA Actually Do? (Practical Capability Guide)

> Har capability aur prompt example neeche actual source code ke basis par verify kiya gaya hai.  
> **Important Rule:** Koi bhi desktop control prompt chalane se pehle `CONFIG → SECURITY` par passcode configured hona chahiye aur session mein `unlockDesktopControl` se unlock karna zaroori hai. File-modifying ya shell prompts par confirmation zaroori hoga (testing ke liye hamesha ek disposable sandbox folder jaise `D:\MYRAA_SANDBOX` use karein).

---

## 1. Desktop Assistant (`DESKTOP` & `BROWSER`)

- **Setup & Permissions:** Python Desktop Agent (`127.0.0.1:8765`) online hona chahiye (`CONFIG → SYSTEM` mein `Desktop Agent Online` check karein). Session start par MYRAA ko desktop passcode bolkar unlock karein (`"Desktop control chalu karo"` -> passcode).
- **Limitations:** Protected paths (`.env`, `.ssh`, `.git/config`, `System32`) aur chained shell commands (`&&`, `|`, `;`) hard-blocked hain.

**Safe Practical Examples (8):**
1. `"Notepad open karo."` -> `openApplication(name="notepad")`
2. `"Mera D:/MYRAA_SANDBOX folder File Explorer mein open karo."` -> `openFolder(path="D:/MYRAA_SANDBOX")`
3. `"D:/MYRAA_SANDBOX mein *.txt files dhundho."` -> `searchFiles(folder="D:/MYRAA_SANDBOX", name="*.txt")`
4. `"Screen ka screenshot lekar Pictures folder mein save karo."` -> `saveScreenshot()`
5. `"Active window mein kya error text dikh raha hai read karo."` -> `readScreen()` *(Tesseract OCR installed hona chahiye)*
6. `"Mere PC ka CPU, RAM aur disk usage batao."` -> `systemInfo()`
7. `"Volume thoda kam karo."` -> `volumeDown(amount=0.05)`
8. `"Playwright desktop browser mein example.com kholo aur page niche scroll karo."` -> `desktopBrowserOpen`, `desktopBrowserScroll`

---

## 2. Coding Assistant (`CODE` & `PROJECT`)

- **Setup & Permissions:** `PROJECTS → Set Active` se workspace project active rakhein. File write/modify/run prompts par confirmation (`"haan"` / UI `Approve`) dena hoga. `AGENTS` workspace mein atomic ChangeSet approval (`Confirm & Execute Patch`) aur `EngineeringRunner` tests chalte hain.
- **Limitations:** `CoderAgent` ke paas khud ka LLM code-gen call nahi hai; real code edits ya toh Live session (`createPythonFile`/`writeCodeFile`) karti hai ya `AGENTS` UI mein provided patch/content se hote hain.

**Safe Practical Examples (8):**
1. `"Mere current project ka architecture analyze karke frontend aur backend layers batao."` -> `analyzeProject()`, `getProjectArchitecture()`
2. `"Project code mein 'DesktopSecurityGate' kahan defined hai aur kahan use hua hai?"` -> `searchProjectCode(query="DesktopSecurityGate")`
3. `"Project ka git branch aur uncommitted changes check karo."` -> `getProjectGitStatus()`
4. `"D:/MYRAA_SANDBOX/sample.py read karke batao usmein kya logic likha hai aur koi bug hai kya."` -> `readFile(path=...)`
5. `"D:/MYRAA_SANDBOX/calc.py mein ek complete CLI calculator likho."` -> Confirmation ke baad `createPythonFile`
6. `"D:/MYRAA_SANDBOX/calc.py ko run karke actual stdout aur exit code dikhao."` -> Confirmation ke baad `runPythonScript`
7. *(`AGENTS` UI)* `AGENTS → Workspace & Plan` mein target file + `proposedContent` / unified diff dekar **`Preview Diff`** click karein -> bina disk touch kiye diff review karein.
8. *(`AGENTS` UI)* `AGENTS → Test & Verify` mein `tsc` ya `vitest` select karke **`Run Verification`** click karein -> real compiler/test failures aur exit codes dekhein.

---

## 3. Research Assistant (`RESEARCH` & `KNOWLEDGE`)

- **Setup & Permissions:** Live web research ke liye internet connection zaroori hai. `RESEARCH` workspace ya Voice/Chat dono se chal sakta hai. Memory mein save karne ke liye human approval (`MEMORY → Pending Approvals` ya `RESEARCH → Memory Proposals`) zaroori hai.
- **Limitations:** Web search DuckDuckGo HTML par rely karta hai; login-protected ya pure client-rendered JS pages `readUrl` se empty aa sakte hain (Playwright use karein).

**Safe Practical Examples (7):**
1. `"React 19 Server Actions ke official documentation ko fetch karke source links ke saath samjhao."` -> `fetchOfficialDocs(technology="React", topic="Server Actions")`
2. `"Gemini Live API websocket architecture par web research karo aur top sources padho."` -> `researchWeb(query=..., fetchTopContent=true)`
3. `"Is URL ko padh kar 5 key takeaways nikalo: https://react.dev/reference/react"` -> `readUrl(url=...)`
4. *(`RESEARCH` UI)* `Official Documentation Only` toggle ON karke `"TypeScript 5.8 release notes"` search karein -> sirf official domains fetch honge.
5. *(`RESEARCH` UI)* `Claims` tab mein `Contradicted` ya `Hypothesis` vs `Verified Conclusion` claims compare karein.
6. *(`RESEARCH` UI)* **`Propose Verified to Memory`** click karein -> sirf verified non-contradicted claims `GoverningMemoryGate` approval queue mein bheje jayenge.
7. *(`RESEARCH` UI)* Purane session par **`Check Freshness`** click karein -> source content hash drift check hoga.

---

## 4. Memory & Learning Assistant (`MEMORY`)

- **Setup & Permissions:** Committed memory edits/approvals operator session se hote hain; sensitive categories (`identity`, `credentials`, `behavior`, `command_pattern`) ke liye Step-Up PIN verification zaroori hai. Sensitive API keys/passwords memory mein mat daalein (DLP guard reject karega).
- **Limitations:** Memory personalization system prompt / retrieval context update karta hai — **AI model ke weights fine-tune nahi hote**.

**Safe Practical Examples (7):**
1. `"Yaad rakho ki mujhe TypeScript aur short concise answers pasand hain."` -> `saveCustomMemory` (`Pending Approvals` mein proposal banega)
2. *(`MEMORY` UI)* `Learn & Ingest → Prompt Learn` mein `"Remember that I work on Windows 11"` submit karein -> `Pending Approvals` mein approve karein.
3. *(`MEMORY` UI)* `Learn & Ingest → Prompt Learn` mein `Temporary (RAM Only)` checkbox tick karke `"Aaj ke session mein sirf English mein baat karo"` submit karein -> `RAM Temp` mein store hoga.
4. `"Mere current project ke baare mein tumhe kya-kya yaad hai?"` -> Retrieval context (`AdaptiveContextRetriever`)
5. *(`MEMORY` UI)* `Learn & Ingest → Document Ingest` se ek `.md` file upload karke proposals generate karein aur approve karein.
6. `"Hamare ingested README document mein installation steps kya likhe hain?"` -> `queryKnowledgeBase`
7. *(`MEMORY` UI)* Kisi committed memory card par **`History`** click karke purane versions compare karein aur **`Propose Rollback`** test karein.

---

## 5. Agentic Task & Control Plane Assistant (`PLANS & DAG`)

- **Setup & Permissions:** Complex multi-step repo goals ke liye `planTask` ya `PLANS & DAG` use karein. Destructive/modifying steps checkpoint par rukte hain (`waiting_for_approval`); approve karne ke liye `PLANS & DAG` UI se cryptographic confirmation deni hoti hai.
- **Limitations:** Default execution budget: max `50` steps, `120` tool calls, `180s` wall clock. `StepExecutor` mein `trackProjectTask` aur `verifyWorkflow` internal stubs hain (real tracking ke liye `PROJECTS` ya direct `trackProjectTask` use karein).

**Safe Practical Examples (6):**
1. `"Is workspace ke README aur package.json ko inspect karne ka ek read-only multi-step task plan banao."` -> `planTask`
2. `"Plan ID <id> ko execute karo."` -> `executeTaskPlan`
3. `"Plan ID <id> ka status, active step aur logs dikhao."` -> `getTaskPlanStatus`
4. `"Chal raha task plan pause karo."` / `"Paused plan resume karo."` -> `pauseTaskPlan` / `resumeTaskPlan`
5. *(`PLANS & DAG` UI)* Plan select karke **`DAG & Waves`** tab mein parallel vs serialized waves aur **`Explainability & Decisions`** tab mein verified vs unverified facts dekhein.
6. *(`PLANS & DAG` UI)* Agar server restart ke baad koi plan `recovery_required` mein ho, **`Budget & Recovery → Reconcile / Recover`** se safe recovery run karein.

---

## 6. Voice, Vision & Multimodal Assistant (`VOICE` & `VISION`)

- **Setup & Permissions:** Microphone permission allow karein. Screen Vision ke liye `Sidebar → VISION → [ Share Screen ]` click karke window/screen select karein. Wake-word ke liye `CONFIG → VOICE → WAKE WORD DETECTION` enable karein.
- **Limitations:** Privacy Shield password managers/incognito windows par OCR/capture suppress karta hai; `Avatar3DRenderer` (VRM) UI mein inactive hai (video avatar active hai); `Wake Word` browser Web Speech API par depend karta hai.

**Safe Practical Examples (6):**
1. Voice mode (`Talk to MYRAA...`) on karke Hindi/Hinglish/English mein bolein: `"Mera naam kya hai aur aaj ka plan kya hai?"`
2. Jab MYRAA bol rahi ho, beech mein bolein: `"Ruko MYRAA, pehle meri baat suno"` -> Barge-in turant audio rok dega.
3. Screen share start karke poochein: `"Mere shared screen par abhi kya dikh raha hai aur koi error hai kya?"`
4. `"Mere VS Code mein jo TypeScript error dikh raha hai usse analyze karo."` -> `analyzeVisualCode`
5. `"README.md document ko parse karke sections aur action items batao."` -> `extractDocumentContent`
6. `"Continuous screen perception start karo aur status batao."` -> `toggleContinuousScreenContext`

---

## 7. Study & Learning Companion (`STUDY`)

- **Setup & Permissions:** **Note:** Study Companion ka koi dedicated sidebar UI tab nahi hai — ise **Chat/Voice** ya `/api/study/*` HTTP routes se use karein. Study PDF workspace ke andar hona chahiye.
- **Limitations:** Question parsing regex/heuristic par based hai; external PDF viewer window khud scroll nahi hota (internal `StudySessionManager` page state update hota hai).

**Safe Practical Examples (6):**
1. `"D:/SORA AI/Sora AI/docs/manual_acceptance/README.md ko study session mein load karo."` -> `loadStudyDocument`
2. `"Study session mein page 1 ka section 1 step-by-step explain karo."` -> `explainStudySection`
3. `"Socratic teaching mode enable karo."` -> `toggleTeachingMode(enabled=true, style="socratic")`
4. `"10 minute ka practice/viva mode shuru karo Operating Systems topic par."` -> `setInteractiveTutorMode`
5. `"Dijkstra algorithm par educational YouTube lectures discover karo."` -> `discoverStudyVideos`
6. `"Roz 2 ghante ke hisab se mera personalized study plan banao."` -> `generatePersonalizedStudyPlan`

---

## 8. Proactive Companion, Security & Emergency Controls (`CONTROL` & `SECURITY`)

- **Setup & Permissions:** `CONTROL` Hub (`Sidebar → CONTROL`) aur `CONFIG → SECURITY` se Emergency Stop, Security Lockdown, aur Desktop Passcode manage hote hain.
- **Limitations:** `scheduleTask` aur `cancelBackgroundTask` `HIGH` risk tools hain; `PredictiveContextCoordinator.handleUserResponse()` (HTTP `/api/proactive/respond`) bina mock executor ke simulated string return karta hai.

**Safe Practical Examples (6):**
1. `"Workspace ka immediate git check chalao."` -> `triggerProjectCheck(type="git")`
2. `"Koi naya companion notification ya alert hai?"` -> `getCompanionNotifications()`
3. `"Raat 10 baje se subah 8 baje tak quiet hours enable karo."` -> `updateCompanionPreferences(...)`
4. `"Kya desktop control abhi unlocked hai?"` -> `getDesktopControlStatus()`
5. `"STOP EVERYTHING — Emergency Stop activate karo."` -> `triggerEmergencyStop` (ya `CONTROL → Security` se click karein)
6. *(`CONTROL` Hub / `PLANS & DAG`)* Emergency Stop ya Lockdown ke baad human operator button se **Reset** karke system normal mode mein laayein.

---

## 9. Jo MYRAA Abhi NAHI Kar Sakta (False Promises Se Bachein)

- ❌ **Model weights fine-tune nahi kar sakta** (sirf Memory, KG, Personality profile, aur System Context update hota hai).
- ❌ **Android / Remote Phone control ya pairing nahi kar sakta** (`RETIRED` in desktop-only mode).
- ❌ **Reminders tool ya UI nahi chala sakta** (`backend/reminders/*` unwired hai).
- ❌ **3D VRM Avatar UI mein switch nahi kar sakta** (`avatarMode="video"` hardcoded hai).
- ❌ **Human approval ke bina file edit/delete, memory commit, ya ChangeSet apply nahi kar sakta.**
- ❌ **`.env`, `.ssh`, `.git/config`, ya `System32` jaise protected paths read/modify nahi kar sakta.**
