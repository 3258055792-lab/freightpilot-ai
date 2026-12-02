"""Calculate an internal draft from one pinned competition workbook."""
import hashlib
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from freight_tools import CHANNEL, dispatch
from import_workbook import import_workbook

SAMPLES = Path(__file__).resolve().parents[1] / "data/sample/fp01"
FILES = {key: f"rate-{key}-v1.xlsx" for key in ("A", "B")}


def verified_sample(filename):
    raw = (SAMPLES / filename).read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    manifest = (SAMPLES / "SHA256SUMS").read_text(encoding="utf-8").splitlines()
    if f"{digest}  {filename}" not in manifest:
        raise ValueError(f"合成来源文件校验失败：{filename}")
    return raw, digest


def sample_bytes(key):
    raw, _ = verified_sample(FILES[key])
    return raw


def intake_reference():
    filename = "SOP-01-v1.md"
    try:
        raw, digest = verified_sample(filename)
        text = raw.decode("utf-8").replace("\r\n", "\n")
    except (OSError, ValueError):
        return None
    section = re.search(r"^## (§1 [^\n]+)\n([\s\S]*?)(?=^## |\Z)", text, re.MULTILINE)
    if not section or not section[2].strip():
        return None
    return {"file": filename, "sha256": digest, "section": section[1], "text": section[2].strip()}


def calculate_sample(key, data, values):
    with TemporaryDirectory() as tmp:
        db = Path(tmp) / "rates.db"
        file = Path(tmp) / FILES[key]
        file.write_bytes(data)
        sha = import_workbook(file, db)["source_sha256"]
        rules = {"minimum_billable_cbm": 1, "pricing_method": "whole_shipment",
                 "cbm_boundary_assignment": {"5": "1-5CBM", "10": "5-10CBM"}}
        with closing(sqlite3.connect(db)) as conn, conn:
            for name, rule in rules.items():
                conn.execute("INSERT INTO user_rule_confirmations(workbook_id,scope,rule_key,value_json,original_user_text,confirmation_source) VALUES (1,?,?,?,?,?)",
                             (CHANNEL, name, json.dumps(rule), "synthetic test rule", "synthetic_fixture"))
        candidates = dispatch("freight_classify", {"source_sha256": sha, "product_name": values["product_name"]}, db)["candidates"]
        if len(candidates) != 1:
            raise ValueError("该商品没有唯一的合成运价分类")
        result = dispatch("freight_calculate", {"category": candidates[0]["category"], "source_sha256": sha,
                          "weight_kg": values["weight_kg"], "volume_cbm": values["volume_cbm"]}, db)
        if result["base_freight_usd"] is None and not result.get("trial_issue"):
            raise ValueError(result.get("reason", "无法试算"))
        if result["base_freight_usd"] is not None:
            result["intake_reference"] = intake_reference()
        return result
