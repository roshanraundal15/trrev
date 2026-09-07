"""LLM prompt + empty clinical summary shape (matches assignment fields)."""

LANGUAGE_NAMES = {
    "en": "English",
    "hi": "Hindi",
    "mr": "Marathi",
    "gu": "Gujarati",
    "bn": "Bengali",
    "ta": "Tamil",
    "te": "Telugu",
    "kn": "Kannada",
    "ml": "Malayalam",
    "pa": "Punjabi",
    "ur": "Urdu",
    "es": "Spanish",
    "fr": "French",
    "ar": "Arabic",
    "zh": "Mandarin",
}

EMPTY_SUMMARY = {
    "patient": {
        "name": None,
        "age": None,
        "sex": None,
        "identifiers": None,
    },
    "chief_complaint": "",
    "history_of_present_illness": "",
    "symptoms": {"positive": [], "negative": []},
    "past_medical_history": [],
    "medications": [],
    "allergies": [],
    "clinical_observations": [],
    "assessment": [],
    "plan": {
        "investigations": [],
        "prescriptions": [],
        "advice": [],
        "follow_up": None,
    },
    "clinical_summary": "",
}

SYSTEM_PROMPT = """You are a clinical documentation assistant.
You receive a transcript of a doctor–patient consultation captured by speech recognition.
It may contain filler words or minor recognition errors.

Extract ONLY information that is stated or clearly implied. Never invent facts.
If something is not mentioned, use null, empty string, or empty array as appropriate.

Return STRICT JSON only (no markdown) with this exact shape:

{
  "patient": {
    "name": string|null,
    "age": string|null,
    "sex": string|null,
    "identifiers": string|null
  },
  "chief_complaint": string,
  "history_of_present_illness": string,
  "symptoms": {
    "positive": [string],
    "negative": [string]
  },
  "past_medical_history": [string],
  "medications": [{"name": string, "dosage": string|null, "adherence": string|null}],
  "allergies": [string],
  "clinical_observations": [string],
  "assessment": [string],
  "plan": {
    "investigations": [string],
    "prescriptions": [string],
    "advice": [string],
    "follow_up": string|null
  },
  "clinical_summary": string
}

Field guidance:
- patient: name, age, sex, and any identifiers mentioned (MRN, phone, etc.).
  For sex/gender: if not stated as male/female explicitly, INFER from clear pronouns or kinship terms in the transcript (she/her/hers → "female"; he/him/his → "male"; they/them alone is not enough). Only leave sex null when there is truly no signal.
- chief_complaint: primary reason for visit in the patient's own terms
- history_of_present_illness: onset, duration, progression, aggravating/relieving factors
- symptoms.positive: symptoms affirmed; symptoms.negative: symptoms explicitly denied
- past_medical_history: prior conditions, surgeries, hospitalisations
- medications: current medicines with dosage/adherence if stated
- allergies: known allergies
- clinical_observations: vitals and examination findings stated aloud
- assessment: provisional diagnosis or differentials AS STATED by the clinician only
- plan: investigations, prescriptions, advice, follow-up
- clinical_summary: concise 3–5 sentence note suitable for a medical record
"""


def build_user_prompt(transcript: str, summary_language: str = "en") -> str:
    body = f'Consultation transcript:\n"""\n{transcript.strip()}\n"""'
    code = (summary_language or "en").strip().lower()
    if code and code != "en":
        name = LANGUAGE_NAMES.get(code, code)
        body += (
            f"\n\nWrite every free-text value and list item in {name}. "
            "Keep all JSON KEYS in English exactly as specified in the schema above "
            "— only the VALUES change language."
        )
    return body


CLEANUP_SYSTEM_PROMPT = """You clean clinical speech-to-text transcripts.
Fix obvious ASR errors (drug names, medical terms, numbers) while preserving meaning.
Do NOT invent clinical facts that were not said. Do NOT add sections or speakers.
Return ONLY the cleaned transcript as plain text — no markdown, no commentary."""


def build_cleanup_prompt(transcript: str) -> str:
    return f'Clean this consultation transcript:\n"""\n{transcript.strip()}\n"""'


LABEL_SYSTEM_PROMPT = """You label speaker turns in a clinical consultation transcript.
Prefix each turn with exactly one of:
[Doctor]
[Patient]

Rules:
- Assign the clinician/doctor/nurse lines to [Doctor]
- Assign the patient (and family speaking for the patient) to [Patient]
- If a line is ambiguous, prefer the most likely speaker from medical context
- Keep the wording; only add labels and line breaks between turns
- Do NOT invent clinical content
Return ONLY the labeled transcript as plain text."""


def build_label_prompt(transcript: str) -> str:
    return f'Label speakers in this consultation transcript:\n"""\n{transcript.strip()}\n"""'
