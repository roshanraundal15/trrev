/* MedScribe frontend — mic → WS → live transcript → LLM summary */

const TARGET_SR = 16000;

const state = {
  recording: false,
  ws: null,
  audioCtx: null,
  sourceNode: null,
  workletNode: null,
  processorNode: null,
  muteGain: null,
  stream: null,
  downsampler: null,
  transcript: "",
  chunkCount: 0,
  summary: null,
  recordedInt16Chunks: [], // session PCM for Save Recording
  consultLang: "auto",
  summaryLang: "en",
};

const $ = (id) => document.getElementById(id);
const els = {
  btnStart: $("btnStart"),
  btnStop: $("btnStop"),
  btnClear: $("btnClear"),
  btnSave: $("btnSave"),
  btnProcess: $("btnProcess"),
  btnCleanup: $("btnCleanup"),
  btnLabel: $("btnLabel"),
  btnCopy: $("btnCopy"),
  btnExportPdf: $("btnExportPdf"),
  btnExportJson: $("btnExportJson"),
  btnClearSummary: $("btnClearSummary"),
  micDot: $("micDot"),
  levelBar: $("levelBar"),
  statWords: $("statWords"),
  statChunks: $("statChunks"),
  transcriptBox: $("transcriptBox"),
  statusHint: $("statusHint"),
  connStatus: $("connStatus"),
  pName: $("pName"),
  pAge: $("pAge"),
  pSex: $("pSex"),
  pId: $("pId"),
  sSummary: $("sSummary"),
  sChief: $("sChief"),
  sSymptoms: $("sSymptoms"),
  sAssessment: $("sAssessment"),
  sMeds: $("sMeds"),
  sObs: $("sObs"),
  sAllergies: $("sAllergies"),
  sPMH: $("sPMH"),
  sHistoryFollowup: $("sHistoryFollowup"),
  toast: $("toast"),
  selConsultLang: $("selConsultLang"),
  selSummaryLang: $("selSummaryLang"),
};

class Downsampler {
  constructor(fromRate, toRate = TARGET_SR) {
    this.ratio = fromRate / toRate;
    this.carry = 0;
  }
  process(input) {
    const outLen = Math.max(0, Math.floor((input.length - this.carry) / this.ratio));
    const out = new Float32Array(outLen);
    let pos = this.carry;
    for (let i = 0; i < outLen; i++) {
      const a = Math.floor(pos);
      const b = Math.min(input.length, Math.floor(pos + this.ratio));
      let sum = 0, n = 0;
      for (let j = a; j < b; j++) { sum += input[j]; n++; }
      out[i] = n ? sum / n : 0;
      pos += this.ratio;
    }
    this.carry = pos - input.length;
    return out;
  }
}

function floatTo16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function rms(f32) {
  let s = 0;
  for (let i = 0; i < f32.length; i++) s += f32[i] * f32[i];
  return Math.sqrt(s / (f32.length || 1));
}

function toast(msg, kind = "") {
  els.toast.textContent = msg;
  els.toast.className = "toast" + (kind ? " " + kind : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.add("hidden"), 3200);
}

function setConn(text, cls = "") {
  els.connStatus.textContent = text;
  els.connStatus.className = "pill" + (cls ? " " + cls : "");
}

function setHint(text, cls = "") {
  els.statusHint.textContent = text;
  els.statusHint.className = "hint" + (cls ? " " + cls : "");
}

function wsUrl() {
  const p = location.protocol === "https:" ? "wss" : "ws";
  return `${p}://${location.host}/ws/transcribe`;
}

function readTranscriptFromDom() {
  // Prefer live editable DOM so clinician corrections are used for summarize.
  const domText = (els.transcriptBox.innerText || els.transcriptBox.textContent || "").trim();
  return domText || state.transcript.trim();
}

function updateProcessGate() {
  const hasText = !!readTranscriptFromDom();
  els.btnProcess.disabled = !hasText;
  if (els.btnCleanup) els.btnCleanup.disabled = !hasText;
  if (els.btnLabel) els.btnLabel.disabled = !hasText;
}

function updateCopyGate() {
  const has = !!state.summary;
  els.btnCopy.disabled = !has;
  if (els.btnExportPdf) els.btnExportPdf.disabled = !has;
  if (els.btnExportJson) els.btnExportJson.disabled = !has;
}

function updateStats() {
  const text = readTranscriptFromDom();
  const words = text ? text.split(/\s+/).length : 0;
  els.statWords.textContent = words;
  els.statChunks.textContent = state.chunkCount;
  els.btnSave.disabled = state.recordedInt16Chunks.length === 0;
  updateProcessGate();
}


function setTranscriptText(text, { asHtml = false } = {}) {
  state.transcript = (text || "").trim();
  if (asHtml) {
    els.transcriptBox.innerHTML = text;
  } else {
    els.transcriptBox.textContent = state.transcript;
  }
  updateStats();
}

/** Render [Doctor]/[Patient] labels as colored chips when present. */
function renderLabeledTranscript(text) {
  const raw = (text || "").trim();
  state.transcript = raw;
  if (!/\[Doctor\]|\[Patient\]/i.test(raw)) {
    els.transcriptBox.textContent = raw;
    updateStats();
    return;
  }
  const escaped = raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const html = escaped
    .replace(/\[Doctor\]/gi, '<span class="spk doctor">Doctor</span>')
    .replace(/\[Patient\]/gi, '<span class="spk patient">Patient</span>')
    .replace(/\n/g, "<br>");
  els.transcriptBox.innerHTML = html;
  updateStats();
}

async function postTranscript(path) {
  const transcript = readTranscriptFromDom();
  if (!transcript) return null;
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transcript }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

async function cleanTranscript() {
  try {
    setHint("Cleaning transcript (ASR fix-up)…", "recording");
    if (els.btnCleanup) els.btnCleanup.disabled = true;
    const data = await postTranscript("/api/cleanup");
    if (data?.transcript) {
      setTranscriptText(data.transcript);
      toast("Transcript cleaned");
      setHint("Transcript cleaned. Review, then label speakers or process with AI.", "success");
    }
  } catch (e) {
    toast(e.message || "Clean failed", "error");
    setHint("Could not clean transcript.", "error");
  } finally {
    updateProcessGate();
  }
}

async function labelSpeakers() {
  try {
    setHint("Labeling Doctor / Patient turns…", "recording");
    if (els.btnLabel) els.btnLabel.disabled = true;
    const data = await postTranscript("/api/label-speakers");
    if (data?.transcript) {
      renderLabeledTranscript(data.transcript);
      toast("Speakers labeled");
      setHint("Speakers labeled. Process with AI when ready.", "success");
    }
  } catch (e) {
    toast(e.message || "Label failed", "error");
    setHint("Could not label speakers.", "error");
  } finally {
    updateProcessGate();
  }
}

function exportEmrJson() {
  if (!state.summary) return;
  const blob = new Blob([JSON.stringify(state.summary, null, 2)], { type: "application/json" });
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `medscribe-emr-${ts}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast("EMR JSON downloaded");
}

function exportPdf() {
  if (!state.summary) return;
  const d = state.summary;
  const esc = (s) => String(s ?? "—")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const list = (arr) =>
    (arr && arr.length)
      ? `<ul>${arr.map((x) => `<li>${esc(typeof x === "string" ? x : [x.name, x.dosage].filter(Boolean).join(" — "))}</li>`).join("")}</ul>`
      : "<p>—</p>";
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Clinical Note</title>
<style>
  body{font-family:Segoe UI,system-ui,sans-serif;max-width:720px;margin:32px auto;color:#0f172a;line-height:1.45}
  h1{font-size:1.25rem;margin:0 0 4px} h2{font-size:0.85rem;text-transform:uppercase;letter-spacing:.04em;color:#4f46e5;margin:18px 0 6px}
  .meta{color:#64748b;font-size:0.9rem;margin-bottom:16px} hr{border:none;border-top:1px solid #e2e8f0}
  @media print{body{margin:12mm}}
</style></head><body>
<h1>Clinical Note — MedScribe AI</h1>
<div class="meta">Generated ${new Date().toLocaleString()}</div>
<p><strong>Patient:</strong> ${esc(d.patient?.name)} &nbsp;|&nbsp;
<strong>Age:</strong> ${esc(d.patient?.age)} &nbsp;|&nbsp;
<strong>Gender:</strong> ${esc(d.patient?.sex)} &nbsp;|&nbsp;
<strong>ID:</strong> ${esc(d.patient?.identifiers)}</p>
<hr>
<h2>Clinical Summary</h2><p>${esc(d.clinical_summary)}</p>
<h2>Chief Complaint</h2><p>${esc(d.chief_complaint)}</p>
<h2>Symptoms (+)</h2>${list(d.symptoms?.positive)}
<h2>Symptoms (−)</h2>${list(d.symptoms?.negative)}
<h2>Clinical Impression</h2>${list(d.assessment)}
<h2>Medications</h2>${list(d.medications)}
<h2>Examinations & Tests</h2>${list([...(d.clinical_observations||[]), ...((d.plan&&d.plan.investigations)||[])])}
<h2>Allergies</h2>${list(d.allergies)}
<h2>Past Medical History</h2>${list(d.past_medical_history)}
<h2>History of Present Illness</h2><p>${esc(d.history_of_present_illness)}</p>
<h2>Plan</h2>
<p><strong>Advice:</strong></p>${list(d.plan?.advice)}
<p><strong>Prescriptions:</strong></p>${list(d.plan?.prescriptions)}
<p><strong>Follow-up:</strong> ${esc(d.plan?.follow_up)}</p>
<p style="margin-top:28px;color:#64748b;font-size:0.8rem">Draft AI-assisted note — clinician review required before use in the medical record.</p>
<script>window.onload=function(){window.print()}<\/script>
</body></html>`;
  const w = window.open("", "_blank");
  if (!w) {
    toast("Allow pop-ups to export PDF", "error");
    return;
  }
  w.document.write(html);
  w.document.close();
  toast("Print dialog opened — choose Save as PDF");
}


function appendTranscript(text) {
  state.transcript = (state.transcript + " " + text).trim();
  els.transcriptBox.textContent = state.transcript;
  els.transcriptBox.scrollTop = els.transcriptBox.scrollHeight;
  updateStats();
}

function handleServerMsg(msg) {
  if (msg.type === "transcript") {
    appendTranscript(msg.text);
    state.chunkCount = msg.chunk || state.chunkCount;
    updateStats();
  } else if (msg.type === "chunk_skipped") {
    state.chunkCount = msg.chunk || state.chunkCount;
    updateStats();
  } else if (msg.type === "transcribing") {
    setHint("Transcribing speech segment…", "recording");
  } else if (msg.type === "error") {
    toast(msg.message || "Transcription error", "error");
  }
}

function onPcm(float32) {
  const level = Math.min(1, rms(float32) * 6);
  els.levelBar.style.width = Math.round(level * 100) + "%";
  const down = state.downsampler.process(float32);
  if (!down.length) return;
  const pcm = floatTo16(down);
  // Buffer session audio for Save Recording
  state.recordedInt16Chunks.push(pcm);
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(pcm.buffer);
  }
}

function startScriptProcessor() {
  state.processorNode = state.audioCtx.createScriptProcessor(4096, 1, 1);
  state.muteGain = state.audioCtx.createGain();
  state.muteGain.gain.value = 0;
  state.processorNode.onaudioprocess = (e) => onPcm(e.inputBuffer.getChannelData(0));
  state.sourceNode.connect(state.processorNode);
  state.processorNode.connect(state.muteGain);
  state.muteGain.connect(state.audioCtx.destination);
}

async function beginAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  state.audioCtx = new AC();
  state.downsampler = new Downsampler(state.audioCtx.sampleRate, TARGET_SR);
  state.sourceNode = state.audioCtx.createMediaStreamSource(state.stream);

  if (state.audioCtx.audioWorklet) {
    try {
      await state.audioCtx.audioWorklet.addModule("/static/pcm-worklet-processor.js");
      state.workletNode = new AudioWorkletNode(state.audioCtx, "pcm-capture-processor");
      state.muteGain = state.audioCtx.createGain();
      state.muteGain.gain.value = 0;
      state.workletNode.port.onmessage = (ev) => {
        if (ev.data?.type === "samples") onPcm(ev.data.samples);
      };
      state.sourceNode.connect(state.workletNode);
      state.workletNode.connect(state.muteGain);
      state.muteGain.connect(state.audioCtx.destination);
    } catch (err) {
      console.warn("Worklet failed, using ScriptProcessor", err);
      startScriptProcessor();
    }
  } else {
    startScriptProcessor();
  }

  state.recording = true;
  els.micDot.classList.add("live");
  els.btnStart.disabled = true;
  els.btnStop.disabled = false;
  setHint("Listening… speak naturally. A short pause sends speech for transcription.", "recording");
}

function teardownAudio() {
  try { state.workletNode?.disconnect(); } catch {}
  try { state.processorNode?.disconnect(); } catch {}
  try { state.sourceNode?.disconnect(); } catch {}
  try { state.muteGain?.disconnect(); } catch {}
  try { state.audioCtx?.close(); } catch {}
  state.stream?.getTracks().forEach((t) => t.stop());
  state.workletNode = state.processorNode = state.sourceNode = state.muteGain = null;
  state.audioCtx = null;
  state.stream = null;
}

function setLangSelectsEnabled(enabled) {
  if (els.selConsultLang) els.selConsultLang.disabled = !enabled;
  if (els.selSummaryLang) els.selSummaryLang.disabled = !enabled;
}

async function startRecording() {
  if (state.recording) return;
  els.btnStart.disabled = true;
  setConn("Connecting…");

  state.consultLang = els.selConsultLang ? els.selConsultLang.value : "auto";
  state.summaryLang = els.selSummaryLang ? els.selSummaryLang.value : "en";
  setLangSelectsEnabled(false);

  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    els.btnStart.disabled = false;
    setLangSelectsEnabled(true);
    setConn("Mic denied", "error");
    toast("Microphone access denied", "error");
    return;
  }

  const langQ = encodeURIComponent(state.consultLang || "auto");
  const ws = new WebSocket(`${wsUrl()}?lang=${langQ}`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;

  ws.onopen = async () => {
    setConn("Live", "connected");
    try {
      await beginAudio();
    } catch (e) {
      console.error(e);
      toast("Could not start audio", "error");
      stopRecording();
    }
  };
  ws.onmessage = (evt) => {
    try { handleServerMsg(JSON.parse(evt.data)); } catch {}
  };
  ws.onerror = () => setConn("Error", "error");
  ws.onclose = () => {
    if (state.recording) setConn("Disconnected", "error");
  };
}

function stopRecording() {
  if (!state.recording && !state.ws) {
    els.btnStart.disabled = false;
    return;
  }
  els.btnStop.disabled = true;
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: "end" }));
  }
  teardownAudio();
  state.recording = false;
  els.micDot.classList.remove("live");
  els.levelBar.style.width = "0%";
  els.btnStart.disabled = false;
  setLangSelectsEnabled(true);
  updateStats();
  setHint(
    state.transcript.trim()
      ? "Recording stopped. Review the transcript, then process with AI."
      : "Recording stopped. No speech captured — try speaking a bit louder.",
    state.transcript.trim() ? "success" : "warn"
  );
  setConn("Stopped");
  setTimeout(() => {
    if (state.ws?.readyState === WebSocket.OPEN) state.ws.close();
  }, 3000);
}

function clearTranscript() {
  state.transcript = "";
  state.chunkCount = 0;
  state.recordedInt16Chunks = [];
  els.transcriptBox.textContent = "";
  updateStats();
  setHint("Transcript cleared.");
}

/** Build a playable 16 kHz mono PCM16 WAV from buffered session audio. */
function int16ChunksToWavBlob(chunks, sampleRate = TARGET_SR) {
  const totalLen = chunks.reduce((a, c) => a + c.length, 0);
  const pcm = new Int16Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    pcm.set(c, offset);
    offset += c.length;
  }
  const dataSize = pcm.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (o, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  let pos = 44;
  for (let i = 0; i < pcm.length; i++, pos += 2) view.setInt16(pos, pcm[i], true);
  return new Blob([buffer], { type: "audio/wav" });
}

function saveRecording() {
  if (!state.recordedInt16Chunks.length) {
    toast("No recording to save", "error");
    return;
  }
  const blob = int16ChunksToWavBlob(state.recordedInt16Chunks, TARGET_SR);
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const name = `medscribe-recording-${ts}.wav`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast("Recording saved: " + name);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

function listOrNote(items, empty) {
  if (!items || !items.length) return `<div class="empty-note">${empty}</div>`;
  return `<ul class="list">${items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`;
}

function renderSummary(d) {
  state.summary = d;
  els.pName.textContent = d.patient?.name || "—";
  els.pAge.textContent = d.patient?.age || "—";
  // UI label is Gender; JSON field is sex
  els.pSex.textContent = d.patient?.sex || "—";
  els.pId.textContent = d.patient?.identifiers || "—";

  els.sSummary.innerHTML = d.clinical_summary
    ? escapeHtml(d.clinical_summary)
    : `<div class="empty-note">No summary generated</div>`;

  els.sChief.innerHTML = d.chief_complaint
    ? escapeHtml(d.chief_complaint)
    : `<div class="empty-note">Not captured yet</div>`;

  const pos = d.symptoms?.positive || [];
  const neg = d.symptoms?.negative || [];
  if (!pos.length && !neg.length) {
    els.sSymptoms.innerHTML = `<div class="empty-note">No symptoms extracted yet</div>`;
  } else {
    els.sSymptoms.innerHTML = `<div class="tag-row">
      ${pos.map((s) => `<span class="tag pos">${escapeHtml(s)}</span>`).join("")}
      ${neg.map((s) => `<span class="tag neg">Denies ${escapeHtml(s)}</span>`).join("")}
    </div>`;
  }

  els.sAssessment.innerHTML = listOrNote(d.assessment, "No clinical impression recorded");

  const meds = (d.medications || []).map((m) => {
    if (typeof m === "string") return m;
    return [m.name, m.dosage, m.adherence].filter(Boolean).join(" — ");
  });
  els.sMeds.innerHTML = listOrNote(meds, "Not captured yet");

  // Examinations & Tests = clinical_observations + plan.investigations
  const exams = [
    ...(d.clinical_observations || []),
    ...((d.plan && d.plan.investigations) || []),
  ];
  els.sObs.innerHTML = listOrNote(exams, "Not captured yet");

  els.sAllergies.innerHTML = listOrNote(d.allergies, "Not captured yet");
  els.sPMH.innerHTML = listOrNote(d.past_medical_history, "Not captured yet");

  // History & Follow-up = HPI + plan advice/follow-up
  const histParts = [];
  if (d.history_of_present_illness) {
    histParts.push(`<div class="plan-block"><strong>History of present illness</strong><div>${escapeHtml(d.history_of_present_illness)}</div></div>`);
  }
  if (d.plan?.advice?.length) {
    histParts.push(`<div class="plan-block"><strong>Advice</strong>${listOrNote(d.plan.advice, "")}</div>`);
  }
  if (d.plan?.follow_up) {
    histParts.push(`<div class="plan-block"><strong>Follow-up</strong><div>${escapeHtml(d.plan.follow_up)}</div></div>`);
  }
  if (d.plan?.prescriptions?.length) {
    histParts.push(`<div class="plan-block"><strong>Prescriptions</strong>${listOrNote(d.plan.prescriptions, "")}</div>`);
  }
  els.sHistoryFollowup.innerHTML = histParts.length
    ? histParts.join("")
    : `<div class="empty-note">Not captured yet</div>`;

  // Clinical summary is editable for clinician touch-ups; other fields stay read-only this round.
  els.sSummary.contentEditable = "true";
  els.btnClearSummary.disabled = false;
  updateCopyGate();
}

function clearSummary() {
  state.summary = null;
  ["pName", "pAge", "pSex", "pId"].forEach((id) => { els[id].textContent = "—"; });
  els.sSummary.contentEditable = "false";
  els.sSummary.innerHTML = `<div class="empty-note">Run “Process Transcript with AI” after recording.</div>`;
  els.sChief.innerHTML = `<div class="empty-note">Not captured yet</div>`;
  els.sSymptoms.innerHTML = `<div class="empty-note">No symptoms extracted yet</div>`;
  els.sAssessment.innerHTML = `<div class="empty-note">No clinical impression recorded</div>`;
  els.sMeds.innerHTML = `<div class="empty-note">Not captured yet</div>`;
  els.sObs.innerHTML = `<div class="empty-note">Not captured yet</div>`;
  els.sAllergies.innerHTML = `<div class="empty-note">Not captured yet</div>`;
  els.sPMH.innerHTML = `<div class="empty-note">Not captured yet</div>`;
  els.sHistoryFollowup.innerHTML = `<div class="empty-note">Not captured yet</div>`;
  els.btnClearSummary.disabled = true;
  updateCopyGate();
}

async function processTranscript() {
  const transcript = readTranscriptFromDom();
  if (!transcript) return;
  state.transcript = transcript;
  state.summaryLang = els.selSummaryLang ? els.selSummaryLang.value : state.summaryLang || "en";
  els.btnProcess.disabled = true;
  setHint("Generating clinical summary…", "recording");
  try {
    const res = await fetch("/api/summarize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transcript,
        summary_language: state.summaryLang || "en",
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Summarize failed");
    renderSummary(data);
    setHint("Clinical summary ready.", "success");
    toast("Summary generated");
  } catch (e) {
    toast(e.message || "Failed", "error");
    setHint("Could not generate summary. Check API key / connection.", "error");
  } finally {
    updateProcessGate();
  }
}

/** Serialize every field group for clipboard — same order as UI cards. */
function copySummary() {
  const d = state.summary;
  if (!d) return;

  const lines = [];
  lines.push("CLINICAL RECORD / PRESCRIPTION COPY");
  lines.push("==================================");
  lines.push(
    `Patient Name: ${d.patient?.name || "—"}` +
      `    Age: ${d.patient?.age || "—"}` +
      `    Gender: ${d.patient?.sex || "—"}` +
      `    Identifier: ${d.patient?.identifiers || "—"}`
  );
  lines.push("");

  lines.push("CLINICAL SUMMARY");
  const liveSummary = (els.sSummary.innerText || "").trim();
  lines.push(liveSummary || d.clinical_summary || "—");
  lines.push("");

  lines.push("CHIEF COMPLAINTS");
  lines.push(d.chief_complaint || "—");
  lines.push("");

  lines.push("SYMPTOMS");
  const pos = d.symptoms?.positive || [];
  const neg = d.symptoms?.negative || [];
  if (!pos.length && !neg.length) {
    lines.push("—");
  } else {
    pos.forEach((s) => lines.push(`+ ${s}`));
    neg.forEach((s) => lines.push(`- Denies ${s}`));
  }
  lines.push("");

  lines.push("CLINICAL IMPRESSION");
  if (d.assessment?.length) d.assessment.forEach((a) => lines.push(`- ${a}`));
  else lines.push("—");
  lines.push("");

  lines.push("MEDICATIONS");
  if (d.medications?.length) {
    d.medications.forEach((m) => {
      if (typeof m === "string") lines.push(`- ${m}`);
      else lines.push(`- ${[m.name, m.dosage, m.adherence].filter(Boolean).join(" — ")}`);
    });
  } else lines.push("—");
  lines.push("");

  lines.push("EXAMINATIONS & TESTS");
  const exams = [
    ...(d.clinical_observations || []),
    ...((d.plan && d.plan.investigations) || []),
  ];
  if (exams.length) exams.forEach((e) => lines.push(`- ${e}`));
  else lines.push("—");
  lines.push("");

  lines.push("ALLERGIES");
  if (d.allergies?.length) d.allergies.forEach((a) => lines.push(`- ${a}`));
  else lines.push("—");
  lines.push("");

  lines.push("PAST MEDICAL HISTORY");
  if (d.past_medical_history?.length) d.past_medical_history.forEach((p) => lines.push(`- ${p}`));
  else lines.push("—");
  lines.push("");

  lines.push("HISTORY & FOLLOW-UP");
  if (d.history_of_present_illness) {
    lines.push("History of present illness:");
    lines.push(d.history_of_present_illness);
  }
  if (d.plan?.advice?.length) {
    lines.push("Advice:");
    d.plan.advice.forEach((a) => lines.push(`- ${a}`));
  }
  if (d.plan?.prescriptions?.length) {
    lines.push("Prescriptions:");
    d.plan.prescriptions.forEach((p) => lines.push(`- ${p}`));
  }
  if (d.plan?.follow_up) {
    lines.push(`Follow-up: ${d.plan.follow_up}`);
  }
  if (
    !d.history_of_present_illness &&
    !(d.plan?.advice?.length) &&
    !(d.plan?.prescriptions?.length) &&
    !d.plan?.follow_up
  ) {
    lines.push("—");
  }

  const text = lines.join("\n");
  navigator.clipboard.writeText(text).then(
    () => toast("Copied to prescription"),
    () => toast("Copy failed", "error")
  );
}

els.btnStart.onclick = startRecording;
els.btnStop.onclick = stopRecording;
els.btnClear.onclick = clearTranscript;
els.btnSave.onclick = saveRecording;
els.btnProcess.onclick = processTranscript;
if (els.btnCleanup) els.btnCleanup.onclick = cleanTranscript;
if (els.btnLabel) els.btnLabel.onclick = labelSpeakers;
els.btnCopy.onclick = copySummary;
if (els.btnExportPdf) els.btnExportPdf.onclick = exportPdf;
if (els.btnExportJson) els.btnExportJson.onclick = exportEmrJson;
els.btnClearSummary.onclick = clearSummary;

// Keep state in sync when clinician edits the transcript.
els.transcriptBox.addEventListener("input", () => {
  state.transcript = (els.transcriptBox.innerText || "").trim();
  updateStats();
});

// Editing clinical summary after approval makes Gate 2 stale.
els.sSummary.addEventListener("input", () => {
  if (state.summary) {
    state.summary.clinical_summary = (els.sSummary.innerText || "").trim();
  }
  updateCopyGate();
});

if (els.selConsultLang) {
  els.selConsultLang.addEventListener("change", () => {
    state.consultLang = els.selConsultLang.value;
  });
}
if (els.selSummaryLang) {
  els.selSummaryLang.addEventListener("change", () => {
    state.summaryLang = els.selSummaryLang.value;
  });
}

(async function boot() {
  try {
    const r = await fetch("/api/health");
    const h = await r.json();
    if (!h.groq_configured) {
      setHint("Server is up, but GROQ_API_KEY is not set in backend/.env", "warn");
    }
  } catch {
    setHint("Cannot reach backend health endpoint.", "error");
  }
})();
