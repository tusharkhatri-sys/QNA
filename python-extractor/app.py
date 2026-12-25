#!/usr/bin/env python3
"""
Render-ready Flask API wrapper for the free MCQ extractor.

Endpoints:
    GET  /health   -> health check
    POST /extract  -> JSON { fileName, fileBase64, topic?, lang? }
"""

import base64
import os
import tempfile
from pathlib import Path
from flask import Flask, jsonify, request
from flask_cors import CORS

from extract_questions import extract_text, parse_mcqs

app = Flask(__name__)
CORS(app)

ALLOWED_EXTENSIONS = {".pdf", ".docx", ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff", ".txt"}


@app.get("/health")
def health():
    return jsonify({"ok": True, "service": "qna-python-extractor"})


@app.post("/extract")
def extract():
    body = request.get_json(silent=True) or {}
    file_name = str(body.get("fileName") or "").strip()
    file_base64 = str(body.get("fileBase64") or "").strip()
    topic = str(body.get("topic") or "General").strip()[:80]
    lang = str(body.get("lang") or "eng").strip()[:20]

    if not file_name or not file_base64:
        return jsonify({"success": False, "message": "fileName and fileBase64 are required."}), 400

    ext = Path(file_name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        return jsonify({"success": False, "message": f"Unsupported file type: {ext}"}), 400

    if "," in file_base64:
        file_base64 = file_base64.split(",", 1)[1]

    tmp_path = None
    try:
        raw_bytes = base64.b64decode(file_base64)
        with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tmp:
            tmp.write(raw_bytes)
            tmp_path = tmp.name

        raw_text, source_type = extract_text(tmp_path, lang=lang)
        questions = parse_mcqs(raw_text, topic=topic, source_file=file_name, source_type=source_type)

        return jsonify({
            "success": True,
            "source_type": source_type,
            "count": len(questions),
            "raw_text_preview": raw_text[:500],
            "questions": questions,
        })
    except Exception as e:
        return jsonify({"success": False, "message": str(e), "questions": []}), 500
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port)
