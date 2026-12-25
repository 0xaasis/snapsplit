import json, time, urllib.request, sys
sys.path.insert(0, "/home/hatch/workspace/proactivity/ekjhatka-proof/.pylibs")
from stellar_sdk import Keypair, Server, TransactionBuilder, Network, Asset
from stellar_sdk.exceptions import BadRequestError

server = Server("https://horizon-testnet.stellar.org")

def fund(kp):
    url = f"https://friendbot.stellar.org?addr={kp.public_key}"
    req=urllib.request.Request(url, headers={"User-Agent":"Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        r.read()
    for _ in range(20):
        try:
            return server.load_account(kp.public_key)
        except Exception:
            time.sleep(2)
    raise RuntimeError("fund timeout " + kp.public_key)

def bal(pub):
    acct = server.accounts().account_id(pub).call()
    for b in acct["balances"]:
        if b["asset_type"] == "native":
            return float(b["balance"])
    return 0.0

coord = Keypair.random()
buyers = [Keypair.random() for _ in range(3)]
merchant = Keypair.random()
for kp in [coord] + buyers + [merchant]:
    fund(kp)
print("funded all")

def group_tx(amounts):
    acct = server.load_account(coord.public_key)
    tb = TransactionBuilder(acct, Network.TESTNET_NETWORK_PASSPHRASE, base_fee=1000)
    for buyer, amt in zip(buyers, amounts):
        tb.append_payment_op(destination=merchant.public_key, asset=Asset.native(),
                             amount=str(amt), source=buyer.public_key)
    tx = tb.set_timeout(180).build()
    tx.sign(coord)
    for b in buyers:
        tx.sign(b)
    return tx

result = {}
m0 = bal(merchant.public_key)
b0 = [bal(b.public_key) for b in buyers]
tx = group_tx([10, 10, 10])
resp = server.submit_transaction(tx)
result["success_tx"] = resp["hash"]
result["merchant_before"] = m0
result["merchant_after_success"] = bal(merchant.public_key)
result["buyers_before"] = b0
result["buyers_after_success"] = [bal(b.public_key) for b in buyers]
print("success", resp["hash"], result["merchant_after_success"] - m0)

m1 = bal(merchant.public_key)
b1 = [bal(b.public_key) for b in buyers]
c1 = bal(coord.public_key)
tx2 = group_tx([10, 10, 999999])
try:
    resp2 = server.submit_transaction(tx2)
    result["fail_tx_unexpected"] = resp2["hash"]
    print("UNEXPECTED success", resp2["hash"])
except BadRequestError as e:
    result["fail_error"] = str(e)[:500]
    print("fail as expected:", str(e)[:300])
result["merchant_after_fail"] = bal(merchant.public_key)
result["buyers_after_fail"] = [bal(b.public_key) for b in buyers]
result["coord_before_fail"] = c1
result["coord_after_fail"] = bal(coord.public_key)
result["merchant_delta_fail"] = result["merchant_after_fail"] - m1
result["buyer_deltas_fail"] = [round(a-b, 7) for a, b in zip(result["buyers_after_fail"], b1)]
result["accounts"] = {"coordinator": coord.public_key,
                      "buyers": [b.public_key for b in buyers],
                      "merchant": merchant.public_key}
with open("result.json", "w") as f:
    json.dump(result, f, indent=2)
print(json.dumps(result, indent=2))
