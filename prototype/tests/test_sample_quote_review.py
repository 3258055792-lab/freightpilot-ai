import hashlib
import sqlite3
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from unittest.mock import patch
import unittest
import uuid
from pathlib import Path

from approval_service import ApprovalStore, ServiceError
from workbench_draft import dispatch


class SampleQuoteReviewTest(unittest.TestCase):
    def test_saved_route_to_china_cannot_request_a_brazil_trial_until_corrected(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            for original in ["从巴西桑托斯海运到中国宁波", "起运国：巴西；目的国：中国", "路线：巴西（桑托斯）→中国（宁波）"]:
                with self.subTest(original=original):
                    case = str(uuid.uuid4())
                    values = {"product_name": "塑料收纳盒", "weight_kg": "400", "volume_cbm": "3",
                              "destination_country": "巴西", "transport_mode": "海运", "inquiry_text": original}
                    saved = dispatch(store, "save", case, {"expected_version": 1, "rate_source": "A", "input": values})
                    self.assertIn("目的地为中国", saved["review_issue"])
                    with self.assertRaisesRegex(ServiceError, "目的地为中国"):
                        dispatch(store, "request", case, {"version": saved["version"], "input": values})
                    self.assertIsNone(dispatch(store, "read", case, {})["approval"])
                    values["inquiry_text"] += "，最终确认从中国海运到巴西"
                    updated = dispatch(store, "save", case, {"expected_version": saved["version"], "rate_source": "A", "input": values})
                    self.assertIsNone(updated["review_issue"])
                    pending = dispatch(store, "request", case, {"version": updated["version"], "input": values})
                    self.assertEqual(pending["approval"]["state"], "PENDING")

    def test_saved_route_matches_current_customer_confirmation(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            for route, expected in (
                ("从中国发货，目的国和运输方式待确认", "目的国"),
                ("从中国发货到巴西，运输方式：空运或海运", "是否走海运"),
                ("从中国发货到巴西，本票运输方式改为空运", "已指定空运"),
                ("上一票运输方式为空运，本票确认从中国海运到巴西", None),
                ("目的国为巴西但税费待确认，运输方式已确认为海运", None),
                ("中国发货到巴西，运输方式待定，最终确认走海运", None),
            ):
                with self.subTest(route=route):
                    case = str(uuid.uuid4())
                    values = {"product_name": "塑料收纳盒", "weight_kg": "400", "volume_cbm": "3",
                              "destination_country": "巴西", "transport_mode": "海运", "inquiry_text": route}
                    saved = dispatch(store, "save", case, {"expected_version": 1, "rate_source": "B", "input": values})
                    args = {"version": saved["version"], "input": values}
                    if expected:
                        self.assertIn(expected, saved["review_issue"])
                        with self.assertRaisesRegex(ServiceError, expected):
                            dispatch(store, "request", case, args)
                        self.assertIsNone(dispatch(store, "read", case, {})["approval"])
                    else:
                        self.assertIsNone(saved["review_issue"])
                        self.assertEqual(dispatch(store, "request", case, args)["approval"]["state"], "PENDING")

    def test_pending_review_can_be_declined_if_the_rate_scope_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            case = str(uuid.uuid4())
            values = {"product_name": "塑料收纳盒", "volume_cbm": "3", "weight_kg": "400"}
            draft = dispatch(store, "save", case, {"expected_version": 1, "rate_source": "A", "input": values})
            pending = dispatch(store, "request", case, {"version": draft["version"], "input": values})
            approval = pending["approval"]
            key = {"id": approval["approval_id"], "hash": approval["snapshot_hash"],
                   "revision": approval["revision"], "version": pending["version"]}
            with patch("approval_service.draft_review_issue", return_value="请重新核对样例路线"):
                with self.assertRaisesRegex(ServiceError, "请重新核对样例路线"):
                    dispatch(store, "approve", case, key)
                self.assertEqual(dispatch(store, "read", case, {})["approval"]["state"], "PENDING")
                declined = dispatch(store, "reject", case, dict(key, reason="该表已不适用"))
                self.assertEqual(declined["approval"]["state"], "REJECTED")
                self.assertIsNone(declined["quote"])
                self.assertEqual(declined["approval"]["decision_record"]["reason"], "该表已不适用")

    def test_document_route_fields_must_agree_before_sample_trial(self):
        from approval_service import draft_review_issue
        for text, message in (
            ("País de destino: Brasil; Modal: marítimo", None),
            ("Country of destination: Brazil; Mode of transport: ocean freight", None),
            ("País de destino: Brasil; 目的国：中国; Modal: marítimo", "确认本票的目的国"),
            ("País de destino: China; Modal: marítimo", "目的地为中国"),
            ("Pai\u0301s\u00a0de\u00a0destino\tChina\r\nModal  de  transporte: mari\u0301timo", "目的地为中国"),
            ("Destination country: BR; Transport mode: air freight", "已指定空运"),
            ("Destination country: Brazil; Transport mode: TBD", "是否走海运"),
        ):
            with self.subTest(text=text):
                issue = draft_review_issue("B", {"product_name": "塑料收纳盒", "volume_cbm": "3", "weight_kg": "400",
                                                  "destination_country": "巴西", "transport_mode": "海运", "inquiry_text": text})
                if message:
                    self.assertIn(message, issue)
                else:
                    self.assertIsNone(issue)

    def test_a_mixed_original_can_be_saved_but_its_total_cannot_authorize_one_product(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            case = str(uuid.uuid4())
            values = {"product_name": "塑料收纳盒", "weight_kg": "400", "volume_cbm": "3",
                      "destination_country": "巴西", "transport_mode": "海运",
                      "inquiry_text": "中国海运到巴西，混装塑料收纳盒和不锈钢水杯，总体积3方，总毛重400公斤。"}
            row = dispatch(store, "save", case, {"expected_version": 1, "rate_source": "A", "input": values})
            self.assertIn("按每个品名", row["review_issue"])
            self.assertEqual(row["input"], values)
            with self.assertRaisesRegex(ServiceError, "按每个品名"):
                dispatch(store, "request", case, {"version": row["version"], "input": values})
            self.assertIsNone(dispatch(store, "read", case, {})["approval"])
            values["inquiry_text"] = "拆分后本票只有塑料收纳盒，总体积3方，总毛重400公斤。"
            corrected = dispatch(store, "save", case, {"expected_version": row["version"], "rate_source": "A", "input": values})
            self.assertIsNone(corrected["review_issue"])
            request = dispatch(store, "request", case, {"version": corrected["version"], "input": values})
            self.assertEqual(request["approval"]["state"], "PENDING")

    def test_an_unverified_sop_cannot_be_cited_as_a_quotation_reference(self):
        from sample_quote import intake_reference
        with tempfile.TemporaryDirectory() as tmp, patch("sample_quote.SAMPLES", Path(tmp)):
            self.assertIsNone(intake_reference())
            (Path(tmp) / "SOP-01-v1.md").write_text("## §1 新内容\n未登记的文本", encoding="utf-8")
            (Path(tmp) / "SHA256SUMS").write_text("0" * 64 + "  SOP-01-v1.md\n", encoding="utf-8")
            self.assertIsNone(intake_reference())

    def test_switch_back_and_reject_retries(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            case = str(uuid.uuid4())
            values = {"product_name":"塑料收纳盒", "weight_kg":"400", "volume_cbm":"3"}
            def call(action, **payload):
                return dispatch(store, action, case, payload)
            def decision_args(draft):
                a = draft["approval"]
                return dict(id=a["approval_id"], version=draft["version"], hash=a["snapshot_hash"], revision=a["revision"])
            version = 1
            previous = None
            for source, expected in [("A","2460.00"), ("B","2280.00"), ("A","2460.00")]:
                draft = call("save", input=values, expected_version=version, rate_source=source)
                version = draft["version"]
                self.assertIsNone(draft["quote"])
                if previous:
                    self.assertEqual(draft["approval"]["state"], "INVALIDATED")
                    with self.assertRaises(ServiceError):
                        call("approve", **previous)
                request = dict(input=values, version=version)
                with self.assertRaises(ServiceError):
                    call("review", **request)
                trial = call("request", **request)
                trial = call("approve", **decision_args(trial))
                calculated = call("calculate", **decision_args(trial))
                self.assertEqual(calculated["quote"]["base_freight_usd"], expected)
                reference = calculated["quote"]["intake_reference"]
                raw = (Path(__file__).resolve().parents[2] / "data/sample/fp01" / reference["file"]).read_bytes()
                self.assertEqual(reference["sha256"], hashlib.sha256(raw).hexdigest())
                self.assertIn(reference["section"], raw.decode("utf-8"))
                self.assertIn(reference["text"], raw.decode("utf-8"))
                self.assertEqual(calculated["quote_history"][-1]["intake_reference"], reference)
                review = call("review", **request)
                self.assertEqual(review["approval"]["snapshot"]["quote"], calculated["quote"])
                previous = decision_args(review)
                if version < 4:
                    call("approve", **previous)
                else:
                    call("reject", **previous, reason="请核对 B23 的打托服务费")
                    replay = call("reject", **previous, reason="请核对 B23 的打托服务费")
                    self.assertEqual(replay["approval"]["decision_record"]["reason"], "请核对 B23 的打托服务费")
                    with self.assertRaises(ServiceError):
                        call("reject", **previous, reason="另一条理由")
                    self.assertEqual(call("review", **request)["approval"]["state"], "REJECTED")
                    with self.assertRaises(ServiceError):
                        call("approve", **previous)
                    with self.assertRaises(ServiceError):
                        call("calculate", **previous)
            history = call("read")["quote_history"]
            self.assertEqual([row["source"]["file"] for row in history],
                             ["rate-A-v1.xlsx", "rate-B-v1.xlsx", "rate-A-v1.xlsx"])
            self.assertEqual([row["review_state"] for row in history], ["INVALIDATED","INVALIDATED","REJECTED"])
            self.assertEqual([row["decision"] for row in history], ["APPROVE","APPROVE","REJECT"])
            self.assertEqual(history[-1]["review_reason"], "请核对 B23 的打托服务费")
            self.assertEqual({row["trial_state"] for row in history}, {"CONSUMED"})
            self.assertEqual(len({row[key] for row in history for key in ("trial_id","review_id")}), 6)

    def test_denied_trial_survives_revision_and_restart_as_a_separate_no_calculation_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            database = Path(tmp) / "cases.db"
            store = ApprovalStore(database)
            store.seed_demo()
            case = str(uuid.uuid4())
            values = {"product_name": "塑料收纳盒", "weight_kg": "400", "volume_cbm": "3"}

            def call(action, **body):
                return dispatch(store, action, case, body)

            def decide_args(draft):
                approval = draft["approval"]
                return dict(id=approval["approval_id"], version=draft["version"],
                            hash=approval["snapshot_hash"], revision=approval["revision"])

            old = call("save", input=values, expected_version=1, rate_source="A")
            pending = call("request", input=values, version=old["version"])
            rejected = call("reject", **decide_args(pending))
            self.assertIsNone(rejected["quote"])
            self.assertEqual(rejected["past_trial_rejections"], [])
            record = {"case_version": old["version"], "source_ref": "A", "trial_id": pending["approval"]["approval_id"]}

            fresh = call("save", input=values, expected_version=old["version"], rate_source="B")
            self.assertEqual(fresh["quote_history"], [])
            self.assertEqual(fresh["past_trial_rejections"], [record])
            with self.assertRaises(ServiceError):
                call("calculate", **decide_args(rejected))
            trial = call("request", input=values, version=fresh["version"])
            approved = call("approve", **decide_args(trial))
            quote = call("calculate", **decide_args(approved))
            self.assertEqual(quote["quote"]["base_freight_usd"], "2280.00")
            review = call("review", input=values, version=fresh["version"])
            call("approve", **decide_args(review))

            store = ApprovalStore(database)
            latest = call("read")
            self.assertEqual(latest["past_trial_rejections"], [record])
            self.assertEqual([r["source"]["file"] for r in latest["quote_history"]], ["rate-B-v1.xlsx"])
            self.assertEqual(latest["approval"]["scope"], "internal_quote_review")
            self.assertEqual(latest["approval"]["state"], "APPROVED")
            other = dispatch(store, "save", str(uuid.uuid4()), dict(input=values, expected_version=1, rate_source="A"))
            self.assertEqual(other["past_trial_rejections"], [])

    def test_rate_and_density_blocks_stay_with_their_versions_and_transient_errors_can_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "cases.db"
            store = ApprovalStore(db)
            store.seed_demo()
            case_id = str(uuid.uuid4())

            def call(action, **body):
                return dispatch(store, action, case_id, body)

            def decision(draft):
                approval = draft["approval"]
                return dict(id=approval["approval_id"], version=draft["version"],
                            revision=approval["revision"], hash=approval["snapshot_hash"])

            version = 1
            history = []
            for source, volume, weight, cell in [("A", "8", "400", "F5"), ("B", "8", "400", "F5"),
                                                  ("B", "3", "1000", "H5"), ("B", "3", "400", None)]:
                values = {"product_name":"塑料收纳盒", "volume_cbm":volume, "weight_kg":weight}
                draft = call("save", expected_version=version, rate_source=source, input=values)
                version = draft["version"]
                self.assertIsNone(draft["trial_issue"])
                self.assertEqual(draft["past_trial_issues"], history)
                requested = call("request", version=version, input=values)
                approved = call("approve", **decision(requested))
                args = decision(approved)
                if cell is None:
                    with patch("sample_quote.calculate_sample", side_effect=OSError("temporary source error")):
                        with self.assertRaises(OSError):
                            call("calculate", **args)
                    self.assertIsNone(call("read")["trial_issue"])
                    successful = call("calculate", **args)
                    self.assertEqual(successful["quote"]["base_freight_usd"], "2280.00")
                    self.assertEqual(successful["past_trial_issues"], history)
                    continue

                with ThreadPoolExecutor(max_workers=2) as workers:
                    results = list(workers.map(lambda _: call("calculate", **args), range(2)))
                issue = results[0]["trial_issue"]
                self.assertEqual(results[1]["trial_issue"], issue)
                self.assertEqual(issue["source"]["cell"], cell)
                self.assertEqual(issue["source"]["file"], f"rate-{source}-v1.xlsx")
                self.assertEqual(issue["source"]["sha256"], approved["approval"]["snapshot"]["source"]["bytes_sha256"])
                self.assertTrue(issue["next_step"])
                with patch("sample_quote.calculate_sample", side_effect=AssertionError("must reuse saved block")):
                    self.assertEqual(call("calculate", **args)["trial_issue"], issue)
                self.assertIsNone(results[0]["quote"])
                with self.assertRaises(ServiceError):
                    call("review", version=version, input=values)
                self.assertEqual(call("read")["trial_issue"], issue)
                history.append({"case_version": version, **issue})
            with closing(sqlite3.connect(db)) as connection:
                for table, count in [("trial_blocks", 3), ("decisions", 4), ("operations", 1), ("effects", 1), ("results", 1)]:
                    self.assertEqual(connection.execute("SELECT COUNT(*) FROM "+table).fetchone()[0], count)

    def test_destination_confirmation_revises_approved_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            case = str(uuid.uuid4())
            values = {"product_name": "塑料收纳盒", "volume_cbm": "3", "weight_kg": "400"}

            def call(action, **body):
                return dispatch(store, action, case, body)

            def decision(draft):
                approval = draft["approval"]
                return dict(id=approval["approval_id"], version=draft["version"],
                            hash=approval["snapshot_hash"], revision=approval["revision"])

            def reviewed(version):
                request = dict(version=version, input=values)
                trial = call("request", **request)
                approved = call("approve", **decision(trial))
                quote = call("calculate", **decision(approved))
                self.assertEqual(quote["quote"]["base_freight_usd"], "2460.00")
                return call("review", **request)

            original = call("save", input=values, expected_version=1, rate_source="A")
            old = reviewed(original["version"])
            call("approve", **decision(old))
            values["destination_country"] = "巴西"
            updated = call("save", input=values, expected_version=old["version"], rate_source="A")
            self.assertEqual(updated["version"], old["version"] + 1)
            self.assertIsNone(updated["quote"])
            self.assertEqual(updated["approval"]["state"], "INVALIDATED")
            with self.assertRaises(ServiceError):
                call("approve", **decision(old))
            new = reviewed(updated["version"])
            self.assertEqual(new["approval"]["snapshot"]["input"]["destination_country"], "巴西")
            self.assertNotEqual(decision(old)["id"], decision(new)["id"])
            self.assertEqual(new["approval"]["state"], "PENDING")

    def test_inquiry_revision_retires_old_quote_and_requires_a_current_sea_route(self):
        with tempfile.TemporaryDirectory() as tmp:
            database = Path(tmp) / "cases.db"
            store = ApprovalStore(database)
            store.seed_demo()
            case = str(uuid.uuid4())
            fields = {"product_name": "塑料收纳盒", "weight_kg": "400", "volume_cbm": "3",
                      "destination_country": "巴西"}
            sea = "从中国海运到巴西，塑料收纳盒。\n总体积3CBM，总毛重400kg。"
            air = sea.replace("海运", "空运")

            def call(action, **body):
                return dispatch(store, action, case, body)

            def decision(draft):
                approval = draft["approval"]
                return dict(id=approval["approval_id"], version=draft["version"],
                            hash=approval["snapshot_hash"], revision=approval["revision"])

            def save(version, **changes):
                return call("save", input={**fields, **changes}, expected_version=version, rate_source="A")

            def request(draft):
                return call("request", input=draft["input"], version=draft["version"])

            def review(draft):
                approved = call("approve", **decision(request(draft)))
                quote = call("calculate", **decision(approved))
                self.assertEqual(quote["quote"]["base_freight_usd"], "2460.00")
                pending = call("review", input=draft["input"], version=draft["version"])
                return call("approve", **decision(pending))

            # Legacy cases remain usable. Saving the original for the first time binds a new revision.
            legacy = review(save(1))
            current = save(legacy["version"], inquiry_text=sea, transport_mode="海运")
            self.assertEqual(current["version"], legacy["version"] + 1)
            self.assertIsNone(current["quote"])
            self.assertEqual(current["approval"]["state"], "INVALIDATED")
            reviewed = review(current)
            old_id = reviewed["approval"]["approval_id"]
            self.assertEqual(reviewed["approval"]["snapshot"]["input"]["inquiry_text"], sea)

            version = reviewed["version"]
            for route in [dict(inquiry_text=air, transport_mode=""),
                          dict(inquiry_text=air, transport_mode="空运"),
                          dict(inquiry_text="改为空运，重量稍后补充", transport_mode="空运",
                               weight_kg="", volume_cbm="", product_name=""),
                          dict(inquiry_text=sea, transport_mode="海运", destination_country="德国")]:
                updated = save(version, **route)
                self.assertEqual(updated["version"], version + 1)
                version = updated["version"]
                # Reopen the same database as a new process would after a restart.
                store = ApprovalStore(database)
                latest = call("read")
                self.assertEqual(latest["input"], updated["input"])
                self.assertEqual(latest["version"], version)
                self.assertIsNone(latest["quote"])
                self.assertTrue(latest["review_issue"])
                self.assertEqual(latest["approval"]["state"], "INVALIDATED")
                self.assertEqual(latest["quote_history"][-1]["review_id"], old_id)
                self.assertEqual(latest["quote_history"][-1]["decision"], "APPROVE")
                with self.assertRaises(ServiceError) as blocked:
                    request(latest)
                self.assertEqual(blocked.exception.code, "DRAFT_REVIEW_REQUIRED")
                with self.assertRaises(ServiceError):
                    call("approve", **decision(reviewed))
                with self.assertRaises(ServiceError):
                    call("calculate", **decision(reviewed))

            with self.assertRaises(ServiceError) as missing_context:
                save(version)
            self.assertEqual(missing_context.exception.code, "INQUIRY_CONTEXT_REQUIRED")
            self.assertEqual(call("read")["version"], version)

            corrected = save(version, inquiry_text=sea, transport_mode="海运")
            self.assertIsNone(corrected["review_issue"])
            self.assertIsNone(corrected["quote"])
            unchanged = save(corrected["version"], inquiry_text=sea, transport_mode="海运")
            self.assertEqual(unchanged["version"], corrected["version"])
            pending = request(corrected)
            self.assertEqual(pending["approval"]["state"], "PENDING")
            self.assertNotEqual(pending["approval"]["approval_id"], old_id)
            self.assertIsNone(pending["quote"])

    def test_unbound_browser_replay_only_needs_refresh_when_it_could_keep_a_live_approval(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            case = str(uuid.uuid4())
            fields = {"product_name": "塑料收纳盒", "weight_kg": "400", "volume_cbm": "3"}
            def save(version, *, browser=True, values=fields, **extra):
                return dispatch(store, "save", case, {"expected_version": version, "input": values,
                                "rate_source": "A", **extra}, browser_form=browser)
            draft = save(1)
            self.assertEqual(save(2)["version"], 2)
            pending = dispatch(store, "request", case, {"version": 2, "input": fields})
            self.assertEqual(pending["approval"]["state"], "PENDING")
            for expected in (1, 2):
                with self.assertRaises(ServiceError) as ambiguous:
                    save(expected)
                self.assertEqual(ambiguous.exception.code, "INQUIRY_CONTEXT_REQUIRED")
            # The direct service contract and an explicitly empty current form both remain idempotent.
            self.assertEqual(save(2, browser=False)["version"], 2)
            self.assertEqual(save(2, form_inquiry_text="")["approval"]["approval_id"],
                             pending["approval"]["approval_id"])
            changed = save(2, values={**fields, "weight_kg": "600"})
            self.assertEqual(changed["version"], 3)
            self.assertEqual(changed["approval"]["state"], "INVALIDATED")

    def test_line_endings_preserve_previous_inquiry_evidence_and_approval_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = ApprovalStore(Path(tmp) / "cases.db")
            store.seed_demo()
            case = str(uuid.uuid4())
            original = "客户说：海运到巴西。\r\n塑料收纳盒，400公斤。"
            fields = {"product_name": "塑料收纳盒", "weight_kg": "400", "volume_cbm": "3",
                      "destination_country": "巴西", "transport_mode": "海运", "inquiry_text": original}
            def call(action, **body):
                return dispatch(store, action, case, body)
            draft = call("save", expected_version=1, input=fields, rate_source="A")
            v = draft["version"]
            pending = call("request", version=v, input=fields)["approval"]
            approved = call("approve", id=pending["approval_id"], version=v, revision=pending["revision"],
                            hash=pending["snapshot_hash"])["approval"]
            for ending in ("\n", "\r", "\r\n"):
                other = {**fields, "inquiry_text": original.replace("\r\n", ending)}
                saved = call("save", expected_version=v, input=other, rate_source="A")
                self.assertEqual(saved["version"], v)
                self.assertEqual(saved["input"]["inquiry_text"], original)
                repeat = call("request", version=v, input=other)["approval"]
                self.assertEqual(repeat["approval_id"], approved["approval_id"])
                self.assertEqual(repeat["snapshot_hash"], approved["snapshot_hash"])
                self.assertEqual(repeat["state"], "APPROVED")
            edited = call("save", expected_version=v, input={**fields, "inquiry_text": original+"加急"}, rate_source="A")
            self.assertEqual(edited["version"], v + 1)
            self.assertEqual(edited["approval"]["state"], "INVALIDATED")
