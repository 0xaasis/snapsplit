// Passkey smart wallet, next to the classic flow. The browser runs
// smart-account-kit (pinned, from esm.sh like the Varial SDK). The
// passkey stays on the device, this server never sees it.
//
// The kit deploys from a shared sign-only deployer, so somebody else
// has to source the deploy transaction and pay the fee. That is this
// file, instead of an OpenZeppelin Channels API key. It only submits
// one thing: a CreateContractV2 for the pinned smart account WASM,
// signed by the shared deployer, nothing hanging off it, and with
// constructor args that install exactly one WebAuthn signer for the
// pinned verifier and no policies. A deploy naming a different
// verifier, extra signers or policies is refused before a fee is
// spent. Testnet only.
const {
  rpc, TransactionBuilder, Operation, Address, Keypair, hash, xdr,
  Contract, Account, scValToNative,
} = require('@stellar/stellar-sdk');
const { PASSPHRASE, fundTestnetAccount, isContractAddress } = require('./stellar');
const settle = require('./sorobanSettle');
const { prepareSorobanDeal, SorobanModeError } = require('./sorobanMode');

// stellar-accounts v0.8.0, what smart-account-kit 0.11.1 deploys.
const ACCOUNT_WASM_HASH =
  'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
// Shared WebAuthn verifier on testnet, checked on chain.
const WEBAUTHN_VERIFIER_ADDRESS =
  'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F';
// Native XLM token contract on testnet, for friendbot funding.
const NATIVE_TOKEN_CONTRACT =
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
// The kit's shared deployer, from a public seed. It only salts the
// deploy. It is not a signer on the wallet and never pays fees.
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
  // Constructor args: [signers vec, policies map]. Exactly one
  // External signer, for the pinned WebAuthn verifier, carrying a
  // P-256 public key (65 bytes, 0x04 prefix) plus credential id, and
  // an empty policy map. Anything else could install a signer or
  // verifier this relay never agreed to sponsor.
  const args = create.constructorArgs || [];
  const signers = args.length === 2 && args[0] && args[0].type === 'scvVec'
    ? (args[0].vec || []) : null;
  const policies = args.length === 2 && args[1] && args[1].type === 'scvMap'
    ? (args[1].map || []) : null;
  if (!signers || signers.length !== 1 || !policies || policies.length !== 0) {
    throw new PasskeyRelayError(400,
      'deploy constructor must install exactly one signer and no policies');
  }
  const signer = signers[0].type === 'scvVec' ? (signers[0].vec || []) : [];
  const keyData = signer.length === 3 && signer[2].type === 'scvBytes'
    ? Buffer.from(signer[2].bytes.value || signer[2].bytes) : null;
  if (signer.length !== 3 ||
      signer[0].type !== 'scvSymbol' || signer[0].sym.toString() !== 'External' ||
      signer[1].type !== 'scvAddress' ||
      Address.fromScAddress(signer[1].address).toString() !== WEBAUTHN_VERIFIER_ADDRESS ||
      !keyData || keyData.length <= 65 || keyData[0] !== 0x04) {
    throw new PasskeyRelayError(400,
      'deploy constructor signer is not one WebAuthn signer for the pinned verifier');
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
      'smart account deploy cannot go through: ' + settle.safeSimError(sim.error));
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

// On-chain truth for one passkey wallet address. The page must not
// say "ready" or link the explorer until this confirms the contract
// instance is really on the ledger: a stored passkey credential can
// exist while its deploy never landed, and the explorer indexes a
// fresh contract a little after the chain has it, so an instant
// explorer tap can read "contract not found" for a wallet that is
// fine. Existence and the pinned WASM come from the contract
// instance ledger entry; the balance is a read-only simulation
// against the native token contract, no fee spent.
async function checkPasskeyWallet(body) {
  const address = body && body.address;
  if (!isContractAddress(address)) {
    throw new PasskeyRelayError(400,
      'address must be a contract (C) smart wallet address');
  }
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(address).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  }));
  const found = await settle.rpcServer.getLedgerEntries(key);
  const entry = found.entries && found.entries[0];
  if (!entry) {
    return {
      address, exists: false, smartAccount: false, funded: false,
      balanceStroops: '0', explorerUrl: null,
      latestLedger: found.latestLedger || null,
    };
  }
  const executable = entry.val.contractData.val.instance.executable;
  const smartAccount = executable.type === 'contractExecutableWasm' &&
    executable.wasmHash.toString('hex') === ACCOUNT_WASM_HASH;
  let balanceStroops = 0n;
  if (smartAccount) {
    const sac = new Contract(NATIVE_TOKEN_CONTRACT);
    // Simulation source only, never submitted: sequence is not read.
    const tx = new TransactionBuilder(new Account(SHARED_DEPLOYER, '0'), {
      fee: '100', networkPassphrase: PASSPHRASE,
    })
      .addOperation(sac.call('balance', Address.fromString(address).toScVal()))
      .setTimeout(30)
      .build();
    const sim = await settle.rpcServer.simulateTransaction(tx);
    if (rpc.Api.isSimulationSuccess(sim) && sim.result) {
      balanceStroops = BigInt(scValToNative(sim.result.retval));
    }
  }
  return {
    address,
    exists: true,
    smartAccount,
    funded: balanceStroops > 0n,
    balanceStroops: balanceStroops.toString(),
    // Stellar Lab, not stellar.expert: expert's contract page
    // reads "contract not found" for these smart wallets even
    // after they settle on testnet. Lab reads the chain direct.
    explorerUrl: smartAccount
      ? 'https://lab.stellar.org/r/testnet/contract/' + address
      : null,
    latestLedger: found.latestLedger || null,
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
  validateDeployPayload, relayPasskeyDeploy, checkPasskeyWallet,
  preparePasskeyTestDeal,
};
