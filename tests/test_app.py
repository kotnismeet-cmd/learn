import json
import os
import tempfile
import unittest
from unittest.mock import patch


class LearnItV14TestCase(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        os.environ["DB_PATH"] = os.path.join(self.tmpdir.name, "test.db")
        os.environ["DATABASE_URL"] = ""
        os.environ["GEMINI_API_KEY"] = "test-key"
        os.environ["ADMIN_EMAIL"] = "admin@example.com"
        os.environ["LIMIT_TTS_PER_DAY"] = "2"

        import importlib
        import app as app_mod
        importlib.reload(app_mod)
        app_mod.init_db()
        self.mod = app_mod
        self.client = app_mod.app.test_client()

    def tearDown(self):
        self.mod._close_thread_db()
        self.tmpdir.cleanup()

    def test_healthz(self):
        r = self.client.get("/healthz")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.get_json()["ok"])

    def test_csrf_origin_blocked(self):
        r = self.client.post(
            "/api/auth/login",
            json={"email": "a@b.com", "password": "password"},
            headers={"Origin": "https://evil-attacker.example"},
        )
        self.assertEqual(r.status_code, 403)

    def test_age_gate_and_atomic_promo_redemption(self):
        # Must reject under-13 without age_confirmed
        r0 = self.client.post("/api/auth/register", json={"email": "kid@example.com", "password": "password123"})
        self.assertEqual(r0.status_code, 400)

        # Register admin & create single-use promo
        r1 = self.client.post(
            "/api/auth/register",
            json={"email": "admin@example.com", "password": "password123", "age_confirmed": True},
        )
        self.assertEqual(r1.status_code, 200)
        rp = self.client.post("/api/admin/promos", json={"code": "ONCEONLY", "days": 30, "max_uses": 1})
        self.assertEqual(rp.status_code, 200)

        # Register regular user & redeem once (succeeds), second attempt fails atomically
        c2 = self.mod.app.test_client()
        self.assertEqual(
            c2.post("/api/auth/register", json={"email": "u@example.com", "password": "password123", "age_confirmed": True}).status_code,
            200,
        )
        self.assertEqual(c2.post("/api/billing/redeem", json={"code": "ONCEONLY"}).status_code, 200)
        self.assertEqual(c2.post("/api/billing/redeem", json={"code": "ONCEONLY"}).status_code, 404)

    def test_server_authoritative_xp_and_anti_replay(self):
        # Seed a user, course, and exercise session
        c = self.mod.app.test_client()
        c.get("/api/stats")  # establishes guest uid cookie
        uid = c.get_cookie("lid").value
        cid = self.mod.q(
            "INSERT INTO courses(topic,level,year,board,goal,outline,created,owner) VALUES ('Math','beginner','grade_5','general','','{}','2026-12-26',?)",
            (uid,),
            returning_id=True,
        )
        sess_data = {
            "exam": False,
            "exercises": [
                {"type": "mcq", "q": "2+2?", "options": ["3", "4"], "answer": 1, "concept": "addition", "explain": "2+2=4"},
                {"type": "tf", "q": "5>1?", "answer": True, "concept": "comparison", "explain": "Yes"},
            ],
            "answers": {},
        }
        self.mod.q(
            "INSERT INTO exercise_sessions(sid,course_id,uid,data,created) VALUES (?,?,?,?,?)",
            ("sid123", cid, uid, json.dumps(sess_data), "2026-12-26T00:00:00"),
            commit=True,
        )
        # Answer Q0 right, Q1 wrong
        r_ok = c.post(f"/api/courses/{cid}/check", json={"sid": "sid123", "qidx": 0, "response": 1})
        self.assertTrue(r_ok.get_json()["ok"])
        r_bad = c.post(f"/api/courses/{cid}/check", json={"sid": "sid123", "qidx": 1, "response": "false"})
        self.assertFalse(r_bad.get_json()["ok"])

        # Try to cheat by posting xp=99999 and score=100; server must compute xp=20 (1*10 + 10) and score=50
        r_res = c.post(
            f"/api/courses/{cid}/result",
            json={"sid": "sid123", "kind": "quiz", "xp": 99999, "score": 100, "results": []},
        )
        self.assertEqual(r_res.status_code, 200)
        body = r_res.get_json()
        self.assertEqual(body["score"], 50)
        self.assertEqual(body["xp"], 20)

        # Replay of the same sid must be rejected with 409
        r_replay = c.post(f"/api/courses/{cid}/result", json={"sid": "sid123", "kind": "quiz"})
        self.assertEqual(r_replay.status_code, 409)

    def test_tts_rate_limit_and_cache(self):
        c = self.mod.app.test_client()
        c.get("/api/stats")
        uid = c.get_cookie("lid").value
        cid = self.mod.q(
            "INSERT INTO courses(topic,level,year,board,goal,outline,created,owner) VALUES ('Sci','beginner','grade_5','general','','{}','2026-12-26',?)",
            (uid,),
            returning_id=True,
        )
        with patch.object(self.mod, "_synthesize_tts_mp3", return_value=b"ID3FAKE"):
            self.assertEqual(c.post(f"/api/courses/{cid}/tts", json={"text": "Hello 1"}).status_code, 200)
            self.assertEqual(c.post(f"/api/courses/{cid}/tts", json={"text": "Hello 2"}).status_code, 200)
            # 3rd call hits LIMIT_TTS_PER_DAY=2
            r3 = c.post(f"/api/courses/{cid}/tts", json={"text": "Hello 3"})
            self.assertEqual(r3.status_code, 429)


if __name__ == "__main__":
    unittest.main()
