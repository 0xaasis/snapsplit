// Real passkey smart wallet support, next to the classic flow.
//
// The browser runs smart-account-kit (pinned, loaded from esm.sh the
// same way the Varial SDK is). Creating a wallet runs the device
// WebAuthn ceremony on the phone or computer in front of the page:
// fingerprint, face, or PIN. The passkey never leaves the device and
// this server never sees it. What the kit hands back is a signed
// deploy authorization for a fresh OpenZeppelin smart account whose
// only signer is that passkey.
//
// smart-account-kit deploys from a shared, sign-only deployer, so the
// deploy needs a relayer to source the transaction and pay the fee.
// That relayer is this file instead of an OpenZeppelin Channels API
// key: a throwaway friendbot coordinator sources one deploy call and
// pays the small testnet fee. The relay is deliberately narrow. It
// only submits a CreateContractV2 for the pinned OpenZeppelin smart
// account WASM, authorized by the kit's shared deployer, with no
// sub-invocations. Anything else is refused before a fee is spent, so
// this endpoint cannot be used as a general fee sponsor.
//
// Testnet only, same as the rest of SnapSplit. The classic flow is
// unchanged and stays the default.
const {
  rpc, TransactionBuilder, Operation, Address, Keypair, hash, xdr,
} = require('@stellar/stellar-sdk');
const { PASSPHRASE, fundTestnetAccount, isContractAddress } = require('./stellar');
const settle = require('./sorobanSettle');
const { prepareSorobanDeal, SorobanModeError } = require('./sorobanMode');

// stellar-accounts v0.8.0 smart account build, the one
// smart-account-kit 0.11.1 deploys for new wallets. The simulated
// passkey proof wallet in docs/smart-account-buyer.md runs this same
// WASM, checked on chain.
const ACCOUNT_WASM_HASH =
  'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
// Shared WebAuthn verifier on testnet: the external signer address on
// the proof wallet, read from the smart account indexer and checked
// to exist on chain.
const WEBAUTHN_VERIFIER_ADDRESS =
  'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F';
// Native XLM token contract (SAC) on testnet, for auto-funding a new
// wallet from friendbot through the kit.
const NATIVE_TOKEN_CONTRACT =
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
// The kit's shared deployer is deterministic from a public seed. It
// only salts the deploy and signs the deploy authorization; it is not
// a signer on the wallet and must never hold funds or pay fees.
const SHARED_DEPLOYER = Keypair.fromRawEd25519Seed(
  hash(Buffer.from('openzeppelin-smart-account-kit'))).publicKey();

class PasskeyRelayError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'PasskeyRelayError';
    this.status = status;
  }
}

// Validate a kit relayer payload { func, auth } as exactly one smart
// account deploy. Returns { func, auth } as XDR objects. Throws
// PasskeyRelayError(400) for anything else, before any network call.
function validateDeployPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PasskeyRelayError(400, 'body must be a JSON object');
  }
  if (body.xdr !== undefined) {
    throw new PasskeyRelayError(400,
      'this relay only takes a smart account deploy as { func, auth }');
  }
  if (typeof body.func !== 'string' || !Array.isArray(body.auth) ||
      body.auth.length !== 1 || typeof body.auth[0] !== 'string') {
    throw new PasskeyRelayError(400, 'expected { func, auth: [one signed entry] }');
  }
  let func;
  let entry;
  try { func = xdr.HostFunction.fromXDR(body.func, 'base64'); }
  catch { throw new PasskeyRelayError(400, 'func is not valid host function XDR'); }
  try { entry = xdr.SorobanAuthorizationEntry.fromXDR(body.auth[0], 'base64'); }
  catch { throw new PasskeyRelayError(400, 'auth entry is not valid XDR'); }

  if (func.type !== 'hostFunctionTypeCreateContractV2') {
    throw new PasskeyRelayError(400,
      'this relay only deploys smart accounts, it does not sponsor other calls');
  }
  const create = func.createContractV2;
  if (!create.executable ||
      create.executable.type !== 'contractExecutableWasm' ||
      create.executable.wasmHash.toString('hex') !== ACCOUNT_WASM_HASH) {
    throw new PasskeyRelayError(400,
      'deploy is not the pinned OpenZeppelin smart account WASM');
  }
  const preimage = create.contractIdPreimage;
  if (!preimage || preimage.type !== 'contractIdPreimageFromAddress' ||
      Address.fromScAddress(preimage.fromAddress.address).toString() !== SHARED_DEPLOYER) {
    throw new PasskeyRelayError(400, 'deploy is not salted by the shared deployer');
  }
  // The one auth entry must approve exactly this deploy, signed by the
  // shared deployer, with nothing hanging off the root invocation.
  if (settle.entryAddress(entry) !== SHARED_DEPLOYER) {
    throw new PasskeyRelayError(400, 'auth entry is not signed by the shared deployer');
  }
  const root = entry.rootInvocation;
  if (!root || root.subInvocations.length !== 0 ||
      !root.function ||
      root.function.type !== 'sorobanAuthorizedFunctionTypeCreateContractV2HostFn' ||
      root.function.createContractV2HostFn.toXDR('base64') !== create.toXDR('base64')) {
    throw new PasskeyRelayError(400, 'auth entry does not approve exactly this deploy');
  }
  const creds = entry.credentials;
  const addrCreds = creds.type === 'sorobanCredentialsAddress' ? creds.address
    : creds.type === 'sorobanCredentialsAddressV2' ? creds.addressV2 : null;
  if (!addrCreds || addrCreds.signature.type === 'scvVoid') {
    throw new PasskeyRelayError(400, 'auth entry is not signed');
  }
  return { func, auth: [entry] };
}

// Submit one validated deploy. A fresh friendbot coordinator sources
// the transaction and pays the fee; it holds nothing else and is
// thrown away. Enforce simulation first, so a bad signature is
// refused before a fee is spent. Answers in the shape the kit's
// RelayerClient expects: { success, hash, status }.
async function relayPasskeyDeploy(body) {
  const { func, auth } = validateDeployPayload(body);
  const coordinator = Keypair.random();
  await fundTestnetAccount(coordinator.publicKey());
  const source = await settle.rpcServer.getAccount(coordinator.publicKey());
  const tx = new TransactionBuilder(source, {
    fee: '1000', networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.invokeHostFunction({ func, auth }))
    .setTimeout(180)
    .build();
  const sim = await settle.rpcServer.simulateTransaction(tx, undefined, 'enforce');
  if (!rpc.Api.isSimulationSuccess(sim)) {
    throw new PasskeyRelayError(409,
      'smart account deploy cannot go through: ' + (sim.error || 'simulation failed'));
  }
  const built = rpc.assembleTransaction(tx, sim).build();
  built.sign(coordinator);
  const result = await settle.submitSettle(built);
  if (result.status !== 'SUCCESS') {
    throw new PasskeyRelayError(409,
      'smart account deploy did not land (' + result.status + '), try creating the wallet again');
  }
  return {
    success: true,
    hash: result.hash,
    status: result.status,
    ledger: result.ledger || null,
    networkFeePayer: coordinator.publicKey(),
    buyerNetworkFee: '0',
  };
}

// One-tap group test for a freshly created passkey wallet. The server
// makes a throwaway merchant and a clearly labelled demo buyer, both
// friendbot funded, prepares a real 2-buyer Soroban deal (passkey
// wallet 1 XLM + demo buyer 1 XLM), and signs only the demo buyer's
// entry. The passkey buyer still has to sign their own entry on their
// device; submit then settles through the normal Soroban submit path
// and refuses until that real passkey signature is in.
async function preparePasskeyTestDeal(body, secret) {
  const buyer = body && body.buyer;
  if (!isContractAddress(buyer)) {
    throw new PasskeyRelayError(400,
      'buyer must be a contract (C) smart wallet address');
  }
  const merchant = Keypair.random();
  const demoBuyer = Keypair.random();
  await fundTestnetAccount(merchant.publicKey());
  await fundTestnetAccount(demoBuyer.publicKey());
  let prep;
  try {
    prep = await prepareSorobanDeal({
      merchant: merchant.publicKey(),
      asset: { code: 'XLM' },
      buyers: [
        { address: buyer, share: '1' },
        { address: demoBuyer.publicKey(), share: '1' },
      ],
    }, secret);
  } catch (e) {
    if (e instanceof SorobanModeError) {
      throw new PasskeyRelayError(e.status,
        'test deal cannot be prepared: ' + e.message +
        ' If the passkey wallet was just created, give its testnet funding a few seconds and try again.');
    }
    throw e;
  }
  const demoSignedEntry = settle.authEntryToXdr(
    await settle.signAuthEntryWithKeypair(
      settle.authEntryFromXdr(prep.entries[demoBuyer.publicKey()]),
      demoBuyer, prep.expiresLedger));
  return {
    ...prep,
    passkeyBuyer: buyer,
    demoBuyer: demoBuyer.publicKey(),
    demoSignedEntry,
    testNote: 'Demo test deal: you pay 1 XLM from your passkey wallet, ' +
      'a labelled demo buyer pays 1 XLM, and a throwaway testnet ' +
      'merchant receives 2 XLM in one contract call. Testnet only, ' +
      'no real money. Signing is not paying: nobody pays unless the ' +
      'whole call settles.',
  };
}

module.exports = {
  ACCOUNT_WASM_HASH, WEBAUTHN_VERIFIER_ADDRESS, NATIVE_TOKEN_CONTRACT,
  SHARED_DEPLOYER, PasskeyRelayError,
  validateDeployPayload, relayPasskeyDeploy, preparePasskeyTestDeal,
};
