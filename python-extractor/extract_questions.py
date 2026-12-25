#!/usr/bin/env python3
"""
Free local MCQ extractor for PDF, Word (.docx), Image, and TXT files.
Outputs structured JSON to stdout.

Usage:
    python extract_questions.py <file_path> [--lang eng+hin] [--topic General]
"""

import argparse
import json
import os
import re
import sys
from pathlib import Path


def extract_text_from_pdf(file_path: str) -> str:
    try:
        import fitz  # PyMuPDF
    except ImportError:
        raise RuntimeError("PyMuPDF is not installed. Run: pip install pymupdf")

    doc = fitz.open(file_path)
    pages = []
    for page in doc:
        text = page.get_text("text")
        if text and text.strip():
            pages.append(text)
    doc.close()
    return "\n".join(pages)


def extract_text_from_docx(file_path: str) -> str:
    try:
        from docx import Document
    except ImportError:
        raise RuntimeError("python-docx is not installed. Run: pip install python-docx")

    doc = Document(file_path)
    lines = [p.text for p in doc.paragraphs if p.text.strip()]
    for table in doc.tables:
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells if c.text.strip()]
            if cells:
                lines.append(" | ".join(cells))
    return "\n".join(lines)


def extract_text_from_image(file_path: str, lang: str = "eng") -> str:
    try:
        from PIL import Image
        import pytesseract
    except ImportError:
        raise RuntimeError("Pillow/pytesseract not installed. Run: pip install Pillow pytesseract")

    img = Image.open(file_path)
    try:
        return pytesseract.image_to_string(img, lang=lang)
    except Exception:
        # Fallback to English if requested language pack is missing
        return pytesseract.image_to_string(img, lang="eng")


def extract_text(file_path: str, lang: str = "eng") -> tuple[str, str]:
    ext = Path(file_path).suffix.lower()
    if ext == ".pdf":
        return extract_text_from_pdf(file_path), "pdf"
    elif ext == ".docx":
        return extract_text_from_docx(file_path), "docx"
    elif ext in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff"}:
        return extract_text_from_image(file_path, lang=lang), "image"
    elif ext == ".txt":
        with open(file_path, "r", encoding="utf-8", errors="ignore") as f:
            return f.read(), "text"
    else:
        raise ValueError(f"Unsupported file type: {ext}. Supported: .pdf, .docx, .png, .jpg, .jpeg, .webp, .txt")


def parse_mcqs(raw_text: str, topic: str = "General", source_file: str = "", source_type: str = "") -> list[dict]:
    """
    Heuristic parser for MCQ text.
    Supports formats like:
      1. Question text?
      a) Option A   b) Option B
      c) Option C   d) Option D
      Ans: a
    """
    # Normalize whitespace and line breaks
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n")

    # Split into blocks starting with a question number (e.g., "1.", "Q1.", "Q.1", "1)")
    q_pattern = re.compile(r"(?m)^\s*(?:Q\.?\s*)?(\d{1,4})[.)]\s+")
    matches = list(q_pattern.finditer(text))
    if not matches:
        return []

    questions = []
    for i, match in enumerate(matches):
        start = match.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        block = text[start:end].strip()
        if not block:
            continue

        # Extract optional answer line
        correct = "a"
        ans_match = re.search(
            r"(?im)^\s*(?:ans(?:wer)?|correct|उत्तर)\s*[:\-]?\s*\(?([a-dA-D])\)?\s*$",
            block,
        )
        if ans_match:
            correct = ans_match.group(1).lower()
            block = block[:ans_match.start()] + block[ans_match.end():]

        # Match options (a), (b), (c), (d) or a., b., c., d. or A), B), C), D)
        opt_pattern = re.compile(r"(?:^|\s)\(?([a-dA-D])[).]\s+")
        opt_matches = list(opt_pattern.finditer(block))

        if len(opt_matches) < 4:
            continue

        # Take first 4 sequential options a, b, c, d
        q_text = block[:opt_matches[0].start()].strip()
        options = {"a": "", "b": "", "c": "", "d": ""}
        found_keys = []

        for j, om in enumerate(opt_matches):
            key = om.group(1).lower()
            if key in found_keys:
                continue
            val_start = om.end()
            val_end = opt_matches[j + 1].start() if j + 1 < len(opt_matches) else len(block)
            val = re.sub(r"\s+", " ", block[val_start:val_end]).strip()
            options[key] = val
            found_keys.append(key)
            if len(found_keys) == 4:
                break

        if not q_text or not all(options[k] for k in ("a", "b", "c", "d")):
            continue

        questions.append({
            "topic": topic,
            "difficulty": "medium",
            "question_text": re.sub(r"\s+", " ", q_text).strip(),
            "option_a": options["a"],
            "option_b": options["b"],
            "option_c": options["c"],
            "option_d": options["d"],
            "correct_option": correct,
            "source_file": os.path.basename(source_file),
            "source_type": source_type,
        })

    return questions


def main():
    parser = argparse.ArgumentParser(description="Extract MCQ questions from PDF, DOCX, Image, or TXT.")
    parser.add_argument("file_path", help="Path to the input file")
    parser.add_argument("--lang", default="eng", help="Tesseract OCR language (e.g. eng or eng+hin)")
    parser.add_argument("--topic", default="General", help="Topic label for extracted questions")
    args = parser.parse_args()

    try:
        raw_text, source_type = extract_text(args.file_path, lang=args.lang)
        questions = parse_mcqs(raw_text, topic=args.topic, source_file=args.file_path, source_type=source_type)
        print(json.dumps({
            "success": True,
            "source_type": source_type,
            "count": len(questions),
            "raw_text_preview": raw_text[:500],
            "questions": questions,
        }, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({
            "success": False,
            "message": str(e),
            "questions": [],
        }, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
