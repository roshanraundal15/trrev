# MedScribe AI

Transcribes a medical consultation live and turns it into a structured clinical summary.

What it does:

1. Capture live microphone audio  
2. Voice Activity Detection (VAD) so silence is not sent to ASR  
3. Speech-to-text with Whisper (via Groq)  
4. Live on-screen transcript  
5. On completion, send full transcript to an LLM  
6. Extract structured medical fields  
7. Produce a concise clinical summary  

Frontend is served by the FastAPI backend (single origin, simple to run).

---

## Project layout

```text
trrev/
├── backend/
│   ├── main.py          # WebSocket + summarize API
│   ├── vad.py           # energy-based VAD
│   ├── audio_utils.py   # PCM → WAV
│   ├── order_buffer.py  # keeps transcript segments in order
│   ├── schema.py        # LLM prompt + summary shape
│   ├── tests/           # VAD and ordering tests
│   └── requirements.txt
├── frontend/
│   ├── index.html
│   ├── style.css
│   ├── app.js
│   └── pcm-worklet-processor.js
└── README.md
```

---

## Setup (Windows)

```bash
git clone https://github.com/roshanraundal15/trrev.git
cd trrev\backend
python -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
```

Create a file named `.env` in `backend` with:

```text
GROQ_API_KEY=your_key_here
```

Get a free key: https://console.groq.com/keys

---

## Run

```bash
cd trrev\backend
venv\Scripts\activate
python -m uvicorn main:app --reload --port 8000
```

Open:

```text
http://localhost:8000
```

---

## How to use

1. Click **Start Mic** and allow the microphone  
2. Speak (doctor–patient style consultation)  
3. Pause briefly — VAD ends the segment and Whisper transcribes it  
4. Watch text appear live in **Live Transcript**  
5. Click **Stop** when finished  
6. Click **Process Transcript with AI**  
7. Review structured fields on the right  

---

## Clinical fields

| Field | UI / JSON |
|---|---|
| Patient details (name, age, sex, identifiers) | Patient Details card |
| Chief complaint | Chief Complaint |
| History of present illness | HPI |
| Symptoms (+ / −) | Symptoms tags |
| Past medical history | Past Medical History |
| Medication history + allergies | Medications / Allergies |
| Clinical observations | Clinical Observations |
| Assessment | Assessment (clinician-stated only) |
| Plan | Investigations, prescriptions, advice, follow-up |
| Clinical summary | bottom summary card |

---

## Pipeline

```text
Browser mic
  → AudioWorklet (or ScriptProcessor fallback)
  → 16 kHz PCM16 over WebSocket
  → Energy VAD
  → speech segments
  → Groq Whisper (async workers, ordered emit)
  → live transcript in UI
  → POST /api/summarize
  → Groq LLM → structured JSON
```

---

## UI controls

- **Start Mic / Stop / Clear / Save Recording** on the transcript panel  
- **Save Recording** downloads a 16 kHz mono WAV of the session  
- **Copy to Prescription** copies every clinical field group  

## Tests

```bash
cd backend
pip install pytest
python -m pytest -q
```

5 tests cover voice activity detection and transcript order.

## Notes

- For demonstration only. Output is a draft and needs clinician review.  
- Assessment fields only include diagnoses **stated by the clinician** — the model is instructed not to invent them.  
