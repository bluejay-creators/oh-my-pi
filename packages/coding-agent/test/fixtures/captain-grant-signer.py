"""Isolated TEST-key signer only. Never reads the user's pins, socket or state."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time

root, home = Path(sys.argv[1]), Path(sys.argv[2])
sys.path.insert(0, str(root / "bin"))
import fm_captain_sign as cs
from cryptography.hazmat.primitives.asymmetric import ec

# Every state/policy/pin path is provided by the Bun test's temporary directory.
subprocess.run([sys.executable, str(root / "bin/fm-captain-signer.py"), "init", "--pubkeys-out",
                os.environ["CAPTAIN_SIGNER_PUBKEYS"]], check=True, stdout=subprocess.DEVNULL)
keys_path = Path(os.environ["CAPTAIN_SIGNER_PUBKEYS"])
keys = json.loads(keys_path.read_text())
private = {}
for presence in ("none", "user-verified"):
    key = ec.generate_private_key(ec.SECP256R1())
    spki = cs.spki_der(key.public_key())
    kid = cs.kid_for(spki)
    keys.append({"kid": kid, "alg": "ES256", "presence": presence, "public_key_spki_b64": cs.b64e(spki)})
    private[presence] = (key, kid)
keys_path.write_text(json.dumps(keys))
server = subprocess.Popen([sys.executable, str(root / "bin/fm-captain-signer.py"), "serve"],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for _ in range(200):
        try:
            with socket.socket(socket.AF_UNIX) as sock:
                sock.connect(os.environ["CAPTAIN_SIGNER_SOCK"])
            break
        except OSError:
            time.sleep(.01)
    for name, presence, ttl in (("valid", "user-verified", 900), ("web", "none", 900),
                                ("expired", "user-verified", 60)):
        action = {"tool": "shell", "command": "echo " + name, "cwd": str(home.resolve())}
        offer = cs.signer_call({"op": "freeze_action_offer", "action": action, "role": "testrole",
                                "host": socket.gethostname().split(".")[0], "namespace": "work", "ttl": ttl,
                                "requester": {"label": "UNVERIFIED", "role": "testrole", "pane": "request-pane"}})
        if not offer.get("ok"):
            raise RuntimeError(offer)
        key, kid = private[presence]
        grant = next(g for g in offer["offer"]["grants"] if g["kid"] == kid)
        at = int(time.time())
        card = offer["offer"]["card_view"]
        item = cs.sign_grant(key, kid, grant, card, at, at + 300, at * 1000 + 5,
                             {"answer": "Allow", "surface": "TEST-phone"})
        bundle = cs.make_bundle(card, [item])
        reply = cs.signer_call({"op": "import", "bundle": bundle})
        if not reply.get("ok"):
            raise RuntimeError(reply)
    reply = cs.issue("ask", "test-ask", "yes", role="testrole", question="Test only [ask:test-ask]",
                     options=[{"label": "yes"}])
    print("ready", flush=True)
    sys.stdin.read()
finally:
    server.terminate()
    server.wait(timeout=5)
