// Deploy the SnapSplit settle contract to Stellar testnet.
// Uploads contracts/snapsplit-settle/wasm/snapsplit_settle.wasm and
// creates one contract instance from a fresh friendbot account.
// Prints JSON: contractId, wasmHash, uploadHash, deployHash.
// Run: node scripts/deploy-soroban.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  rpc, TransactionBuilder, Operation, Address, Keypair, xdr,
} = require('@stellar/stellar-sdk');
const { PASSPHRASE, fundTestnetAccount } = require('../lib/stellar');
const settle = require('../lib/sorobanSettle');

async function submit(server, kp, op) {
  const account = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: '1000', networkPassphrase: PASSPHRASE,
  }).addOperation(op).setTimeout(180).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new Error('simulation failed: ' + settle.safeSimError(sim.error));
  }
  const built = rpc.assembleTransaction(tx, sim).build();
  built.sign(kp);
  const result = await settle.submitSettle(built, server);
  if (result.status !== 'SUCCESS') {
    throw new Error('submit failed: ' + result.status + ' ' + result.hash);
  }
  return { ...result, sim };
}

async function main() {
  const wasmPath = path.join(__dirname, '..', 'contracts',
    'snapsplit-settle', 'wasm', 'snapsplit_settle.wasm');
  const wasm = fs.readFileSync(wasmPath);
  const wasmHash = crypto.createHash('sha256').update(wasm).digest('hex');
  const deployer = Keypair.random();
  await fundTestnetAccount(deployer.publicKey());
  const server = settle.rpcServer;

  const upload = await submit(server, deployer,
    Operation.uploadContractWasm({ wasm }));

  const salt = crypto.randomBytes(32);
  const create = await submit(server, deployer,
    Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeCreateContractV2(
        new xdr.CreateContractArgsV2({
          contractIdPreimage: xdr.ContractIdPreimage
            .contractIdPreimageFromAddress(
              new xdr.ContractIdPreimageFromAddress({
                address: Address.fromString(deployer.publicKey()).toScAddress(),
                salt,
              })),
          executable: xdr.ContractExecutable.contractExecutableWasm(
            Buffer.from(wasmHash, 'hex')),
          constructorArgs: [],
        })),
      auth: [],
    }));
  // Contract id is the create call's return value (an address).
  const done = await server.getTransaction(create.hash);
  const contractId = Address.fromScVal(done.returnValue).toString();
  console.log(JSON.stringify({
    contractId, wasmHash,
    uploadHash: upload.hash, deployHash: create.hash,
    deployer: deployer.publicKey(),
  }, null, 2));
}

main().catch(e => { console.error(e.message); process.exit(1); });
