# MYRAA — Complete Manual Training & Personalization Guide

> **Critical Technical Truth (Model Weights vs. Context Personalization):**  
> MYRAA **does NOT fine-tune AI model weights** (Gemini weights Google ke cloud par immutable hain). Jab aap MYRAA ko "train" ya personalize karte hain, toh aap ye 4 real subsystems update karte hain:
> 1. **Personality Profile (`data/companion_persona.json`):** Mode, 6 traits, display name, language aur Gemini voice preset jo `ContextManager` + `PersonalityEngine` system instructions mein inject hote hain.
> 2. **Governed Persistent Memory (`data/memories.json` + `data/memory_vectors.json`) & Knowledge Graph (`data/knowledge_graph.json`):** Human-approved facts, coding conventions, preferences aur ingested docs jo per-turn `AdaptiveContextRetriever` se prompt context mein aate hain.
> 3. **Session RAM Context (`SessionContextManager`):** Temporary session-only learnings jo sirf current run ke RAM mein rehti hain (kabhi disk par nahi likhti).
> 4. **Project Context (`data/projects.json` & `data/project_decisions.json`):** Active workspace scan, AST map, tasks aur architectural decisions.

> **Security Warning:** **Kabhi bhi API keys, passwords, Bearer tokens, SSH keys, ya `.env` secrets memory ya Prompt Learn mein mat daalein.** `OutputDataFirewall` / `isDlpClean` unhe reject (`422`) ya redact kar dega, aur private credentials memory store mein rakhna unsafe hai.

---

## 1. Personality Training (`CONFIG → PERSONALITY`)

### Exact Navigation & Workflow
1. Left Sidebar mein **`CONFIG`** par click karein (ya Settings section shortcuts mein **`PERSONALITY`** click karein).
2. **`PERSONALITY`** tab (`Personality Studio`) khulega (`frontend/components/PersonalityStudio.tsx`).
3. **Personality Mode** chunein (6 modes available):
   - **`Friendly`** — Warm, polite and approachable (Default voice: `Aoede`)
   - **`Playful`** — Humorous, witty and lighthearted (Default voice: `Zephyr`)
   - **`Caring`** — Empathetic, patient and supportive (Default voice: `Leda`)
   - **`Witty`** — Intelligent humour and clever responses (Default voice: `Puck`)
   - **`Professional`** — Focused, concise and technical (Default voice: `Kore`) *(Note: Coding/error/technical queries par MYRAA turn-level par automatic `Professional` alignment apply karta hai)*
   - **`Expressive`** — Natural conversational expressions and reactions (Default voice: `Aoede`)
4. **6 Trait Sliders (`0%` to `100%`, 5% steps)** fine-tune karein:
   - **`Warmth`** (Cool ↔ Warm)
   - **`Humor`** (Serious ↔ Lighthearted)
   - **`Empathy`** (Task-First ↔ Supportive)
   - **`Conciseness`** (Detailed ↔ Brief)
   - **`Formality`** (Casual ↔ Formal)
   - **`Reaction Frequency`** (None ↔ Lively)
5. **Voice Preset (`Gemini Prebuilt Voice Preset`)** select karein: `Aoede`, `Puck`, `Kore`, `Charon`, `Fenrir`, `Leda`, `Orus`, `Zephyr`.
6. **Display Name & Language:**
   - **`Your Display Name`**: Apna naam likhein (max 64 chars; invisible Unicode aur prompt-injection patterns backend reject karta hai).
   - **`Preferred Language`**: 10 languages (`hinglish`, `hindi`, `english`, `bengali`, `bhojpuri`, `maithili`, `japanese`, `tamil`, `telugu`, `russian`).
7. **Live Check & Save:**
   - **`Response Preview`** card mein sample tone dekhein.
   - **`Save Personality`** click karein (`PUT /api/companion/persona`).
   - Agar active voice session chal raha ho toh **voice preset change** agle turn ke baad session smoothly rotate karega; baaki traits aur instructions turant invalidate (`invalidateInstructionsCache`) hokar reload ho jate hain.
   - Purane settings par lautne ke liye **`Cancel`** (unsaved) ya **`Reset Defaults`** (Friendly defaults) use karein.

---

## 2. Memory-Based Personalization (`MEMORY → Learn & Ingest → Prompt Learn`)

### Step-by-Step Workflow
1. Left Sidebar → **`MEMORY`** open karein.
2. Top tabs mein **`Learn & Ingest`** click karein -> sub-tab **`Prompt Learn`** select karein.
3. **Target Scope** dropdown chunein:
   - **`Scope: Owner Global`** — Har project mein yaad rahega.
   - **`Project: <project_name>`** — Sirf us project ke scope mein isolated rahega.
4. Natural-language instruction box mein rule/preference likhein, jaise:
   - `"Remember that I prefer TypeScript with strict mode."`
   - `"Remember that I use Windows 11."`
   - `"Remember my preferred coding style: small pure functions and early returns."`
   - `"Remember that I want concise technical explanations."`
   - `"Remember my project's architecture preference: clean separation between Gateway and Orchestrator."`
5. Decide karein:
   - **Permanent Proposal:** `Session-only temporary learning` checkbox **unchecked** rakhein aur **`Extract & Propose`** click karein (`POST /api/brain/learn`). Backend `HTTP 202` (`status: pending_approval`) return karega aur `GoverningMemoryGate` mein AES-256-GCM encrypted proposal queue (`memory_approval_queue.enc`) banayega.
   - **Temporary RAM-Only:** `Session-only temporary learning (RAM only, zero disk write)` checkbox **tick** karein aur **`Extract & Propose`** click karein. Ye **`RAM Temp`** sub-tab mein store hoga (`GET /api/brain/temporary-learnings`), disk par kabhi nahi jayega, aur session/app band hone ya **`Expire Now`** click karne par khatam ho jayega.

### Pending Approvals, Approve / Reject & Sensitive Step-Up
1. Proposal banne ke baad **`Review Proposals`** button click karein ya **`MEMORY → Pending Approvals`** tab kholein (`CONTROL → Memory Approvals` se bhi khulta hai).
2. Har pending proposal par:
   - Duplicate/conflict hints (`exact`, `similar`, `conflict` + before/after comparison) dikhte hain.
   - Zaroorat ho toh inline **Edit** karke text/summary/category/importance/tags refine kar sakte hain.
   - **`Approve`** click karein -> backend single-use bound `oneTimeToken` + HMAC `GovernanceProof` verify karke hi `memories.json`, `memory_vectors.json`, aur Knowledge Graph mein commit karega.
   - **Sensitive Categories (`identity`, `credentials`, `behavior`, `command_pattern`):** Approve karte waqt backend Step-Up Challenge PIN (`POST /api/security/step-up/verify`) maangega.
   - Galat/unwanted proposal par **`Reject`** click karein — wo discard ho jayega aur permanent memory mein nahi jayega.

### Permanent Memory Verify, Edit, Versioning, Delete & Retrieval Test
1. **`MEMORY → Committed Memories`** tab mein jaakar confirm karein ki approved memory list mein dikh rahi hai (`Active`, `User Confirmed`, version `v1`).
2. **Edit / Delete / Version Rollback:**
   - Kisi bhi memory card par **Edit** icon se update proposal/edit karein (`PATCH /api/memories/:id`), **Delete** (`DELETE /api/memories/:id`) ya **Archive** karein.
   - **`History`** button par click karke purane versions (max 10 SHA-256 snapshots) compare karein aur **`Propose Rollback`** se kisi purane version par wapas lautne ka proposal banayein.
3. **Retrieval Verify:**
   - **`MEMORY → Learn & Ingest → Verify Retrieval`** sub-tab kholein (`GET /api/memories/context?useAdaptive=true`).
   - Query daalein (e.g. `"TypeScript"`, `"Windows 11"`, `"coding style"`), Project scope policy (`Strict Project Only` vs `Project + Owner Global`) select karein, aur **`Retrieve Context`** click karein.
   - Niche assembled context card aur Knowledge Graph summary mein confirm karein ki aapki approved memory retrieve ho rahi hai.

---

## 3. Document-Based Learning (`MEMORY → Learn & Ingest → Document Ingest`)

1. **`MEMORY → Learn & Ingest → Document Ingest`** sub-tab kholein.
2. Teen input modes mein se ek chunein:
   - **`Upload File`:** `.md`, `.markdown`, `.mdx`, `.txt`, `.pdf`, `.ts`, `.js`, `.py`, `.json`, `.yaml`, `.sql` file attach karein (ya content paste karein), Format (`Markdown`/`Plain Text`/`Code`/`PDF Binary`) select karein.
   - **`Workspace File Path`:** Active workspace ke andar ka relative path dein (e.g. `docs/architecture.md`) — traversal (`..`) aur symlinks blocked hain.
   - **`Public URL (SSRF-Guarded)`:** Public HTTP/HTTPS docs URL dein (loopback/private LAN/metadata hosts blocked hain).
3. Target Scope (`Owner Global` ya `Project: <name>`) select karein aur optional `Session-only temporary learning` tick karein.
4. **`Extract Document Proposals`** click karein:
   - Backend DLP + Prompt Injection scan aur SHA-256 content hash calculate karke structured memory proposals extract karta hai (`HTTP 202 pending_approval`).
5. **`Review Proposals`** (`Pending Approvals`) mein jaakar extracted proposals ko **Approve / Reject** karein.
6. **`Verify Retrieval`** sub-tab (ya Voice mein `queryKnowledgeBase`) se test karein ki document ke facts accurately retrieve ho rahe hain.

---

## 4. Research-Based Learning (`RESEARCH` Workspace)

1. Left Sidebar → **`RESEARCH`** kholein (`ResearchWorkspace.tsx`).
2. Header mein Project scope dropdown chunein (`Global` ya specific project).
3. **`Filters`** button kholkar configure karein:
   - **`Max Sources`** (default `8`)
   - **`Official Documentation Only`** toggle ON karein agar sirf authoritative docs chahiyein.
   - **`Query Refinement`** toggle (multi-step refinement).
4. Research topic enter karein aur **`Start Research`** click karein.
5. Results inspect karein:
   - **`Overview & Summary`**: Synthesis, confidence score, key findings, uncertainties.
   - **`Claims`**: Har claim ka label (`VERIFIED_CONCLUSION`, `CORROBORATED`, `FACT`, `INFERENCE`, `HYPOTHESIS`) aur contradiction flag dekhein.
   - **`Sources`**: Retrieved URLs, reliability score, domain Trust, aur content hashes dekhein.
6. **Memory mein add karne ke liye:**
   - **`Propose Verified to Memory`** button click karein -> UI sirf eligible claims (`VERIFIED_CONCLUSION` ya `CORROBORATED`, non-`HYPOTHESIS`, non-contradicted, `reliability >= 0.7`, valid source URL) ko `GoverningMemoryGate` mein propose karta hai.
   - **`Memory Proposals`** tab (ya `MEMORY → Pending Approvals`) mein **Approve** ya **Reject** karein.
7. **Freshness Check:** Purane session par **`Check Freshness`** click karke dekhein ki source content hash change (drift) hua hai ya nahi, aur zaroorat ho toh **`Propose Re-Verification`** chalayein.

---

## 5. Project-Specific Learning (`PROJECTS` & `AGENTS`)

1. **`PROJECTS` Workspace (`Sidebar → PROJECTS`):**
   - **`Projects` tab:** **`Analyze Project`** click karke naya ya current workspace folder scan karein (TypeScript/Python AST + framework detection), aur jis project par kaam karna ho us par **`Set Active`** click karein.
   - **`Architecture` tab:** Backend/frontend layers, entry points aur component relationships inspect karein.
   - **`Git & Activity` tab:** Current branch, uncommitted files aur recent commits dekhein.
   - **`Tasks & Milestones` tab:** Project-scoped tasks add/update karein (`trackProjectTask` continuity ke saath synced rehta hai).
2. **Project-Scoped Memory:**
   - `MEMORY → Learn & Ingest` mein dropdown se **`Project: <your_project>`** select karke rules/decisions save karein taaki doosre projects mein leak na hon (`strict_project_only` isolation).
3. **`AGENTS` Coding Workspace (`Sidebar → AGENTS`):**
   - Project sync aur AST/KG state **`Workspace & Plan`** mein reflect hota hai.
   - **`Rollback & Memory`** tab mein **`Check Docs & Manifest Versions`** se project dependencies ke saath doc compatibility verify karein aur verified solutions/conventions **`Propose Memory`** se `GoverningMemoryGate` mein bhejein.

---

## 6. Safe Reusable Personalization Instructions (Templates)

| Instruction / Preference | Where to Enter | Persistence | Human Approval? | How to Retrieve & Confirm |
|---|---|---|---|---|
| `"Remember permanently: I prefer strict TypeScript ESM imports and zero any types."` | `MEMORY → Learn & Ingest → Prompt Learn` (Scope: `Owner Global`) | **Persistent** (after approval) | **Yes** (`Pending Approvals → Approve`) | `Verify Retrieval` query `"TypeScript"` + Chat mein poochein: `"Mere TypeScript preferences kya hain?"` |
| `"Remember permanently: Always explain answers concisely in Hinglish with bullet points."` | `MEMORY → Learn & Ingest → Prompt Learn` (Scope: `Owner Global`) | **Persistent** (after approval) | **Yes** (`Pending Approvals → Approve`) | `Verify Retrieval` query `"Hinglish concise"` + naye turn mein response style check karein. |
| `"Remember for this project: Backend API responses must follow RFC 7807 error format."` | `MEMORY → Learn & Ingest → Prompt Learn` (Scope: `Project: <name>`) | **Persistent** (project-scoped) | **Yes** (`Pending Approvals → Approve`) | `Verify Retrieval` (`Strict Project Only` on same project) -> confirm match; doosre project mein empty aana chahiye. |
| `"For this session only, focus only on debugging unit tests and skip UI styling."` | `Prompt Learn` with **`Session-only temporary learning`** checked | **Session-Only (RAM)** | **No** (RAM only) | `RAM Temp` tab mein dekhein; restart ke baad expire check karein. |
| Mode=`Professional`, Conciseness=`90%`, Language=`hinglish`, Display Name=`Sandeep` | `CONFIG → PERSONALITY → Save Personality` | **Persistent** (`companion_persona.json`) | **No** (explicit user Save click) | **`Response Preview`** aur live voice/chat reply ka tone aur naam address verify karein. |
| `"Myraa, yaad rakho main Windows 11 aur VS Code use karta hoon."` | Voice or `CHAT` (triggers `saveCustomMemory`) | **Persistent** (after approval) | **Yes** (`MEMORY → Pending Approvals → Approve`) | `Committed Memories` mein entry dekhein, phir poochein `"Main kaunsa OS aur editor use karta hoon?"` |
