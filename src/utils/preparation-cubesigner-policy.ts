import fs from 'node:fs'
import path from 'node:path'

import type {DeploymentSpec} from '../types/deployment-spec.js'

import {POLICY_BUILD_RECEIPT_SCHEMA, type PolicyToolRunner, assertPolicyReaderFix, runPolicyTool} from './cubesigner-policy-build.js'
import {type ExternalPolicySelection, verifyExternalPolicy} from './cubesigner-policy-import.js'
import {AwaitingInput, localPath, writeJson} from './preparation-io.js'
import {proofFileHash, proofRegularFile} from './proof-software-release.js'

export const POLICY_COMPILER_INPUT = '.scrollsdk/inputs/cubesigner-policy/compiler.json'
export const POLICY_OUTPUT = '.data/cubesigner-policy'

export function needsPreparationPolicy(spec: DeploymentSpec): boolean {
  return Boolean(spec.bridge?.cubesigner && spec.bridge.cubesigner.mode !== 'transport_only')
}

/** Export only; publication and governed attachment remain separate operator actions. */
export async function prepareCubesignerPolicy(root: string, command: (args: string[]) => Promise<void>, run: PolicyToolRunner = runPolicyTool): Promise<void> {
  const input = localPath(root, POLICY_COMPILER_INPUT)
  const inputTemplate = {
    compilerImage: 'ghcr.io/dogeos69/cubesigner-policy-compiler@sha256:REPLACE_WITH_RELEASE_IMAGE_DIGEST',
    expectedCoreRevision: 'REPLACE_WITH_RELEASE_CORE_COMMIT',
    sourceRepo: 'REPLACE_WITH_LOCAL_CORE_CHECKOUT_CONTAINING_THAT_COMMIT',
  }
  if (!fs.existsSync(input)) writeJson(input, inputTemplate)
  let selection: {buildReceiptSha256?: unknown; compilerImage?: unknown; expectedCoreRevision?: unknown; method?: unknown; sourceRepo?: unknown}
  try {selection = JSON.parse(fs.readFileSync(proofRegularFile(input, 16 * 1024), 'utf8'))} catch {
    throw new AwaitingInput({file: input, inputTemplate, message: 'Policy compiler input must be a JSON object. Use the private compiler image digest and Core commit from the approved Core release; no credentials belong in this file.'})
  }

  if (selection?.method === 'external') {
    const verified = verifyExternalPolicy(root, selection as ExternalPolicySelection)
    if (typeof selection.sourceRepo !== 'string' || !selection.sourceRepo.trim() || !fs.existsSync(path.resolve(root, selection.sourceRepo))) {
      throw new AwaitingInput({
        file: input,
        inputTemplate: {buildReceiptSha256: selection.buildReceiptSha256, expectedCoreRevision: selection.expectedCoreRevision, method: 'external', sourceRepo: inputTemplate.sourceRepo},
        message: 'External policy reuse requires a local Core checkout to verify core #1712 ancestry. Supply sourceRepo in the policy selection, or rerun setup cubesigner-policy import with the same pinned inputs and --source-repo.',
      })
    }

    // Legacy imports also need the reader fix; artifact integrity alone does not establish ancestry.
    assertPolicyReaderFix(path.resolve(root, selection.sourceRepo), verified.receipt.coreRevision, run)
    writeJson(localPath(root, '.data/cubesigner-policy-governance-handoff.json'), {
      buildReceipt: {path: `${POLICY_OUTPUT}/build-receipt.json`, sha256: proofFileHash(verified.receiptFile)},
      buildScript: verified.receipt.buildScript,
      coreRevision: verified.receipt.coreRevision,
      instructions: [
        'This import records operator-declared build provenance and checks local hashes; it does not independently reproduce the build or verify governance.',
        'If the reviewed artifact is already published and attached, preserve those operations and obtain the governed release/attachment receipts; do not publish or attach it again.',
        'Use setup cubesigner-policy prepare-input and prepare to import the published expected version before approval. Follow docs/cubesigner-preparation.md; attachment approval follows the Core TEE key runbook, and activation is verified before installation.',
      ],
      schema: 'scrollsdk/cubesigner-policy-governance-handoff/v1',
      status: 'external-build-imported-governance-unverified',
      wasm: {path: `${POLICY_OUTPUT}/cubesigner_verifier_policy.wasm`, sha256: verified.wasmSha256},
    })
    return
  }

  if (!selection || typeof selection !== 'object'
    || selection.method !== undefined
    || typeof selection.compilerImage !== 'string' || !/^ghcr\.io\/dogeos69\/cubesigner-policy-compiler@sha256:[\da-f]{64}$/.test(selection.compilerImage)
    || typeof selection.expectedCoreRevision !== 'string' || !/^[\da-f]{40}$/.test(selection.expectedCoreRevision)
    || typeof selection.sourceRepo !== 'string' || !fs.existsSync(path.resolve(root, selection.sourceRepo))) {
    throw new AwaitingInput({file: input, inputTemplate, message: 'Supply the policy compiler digest and full Core commit from the approved Core release (not the proof producer), and a local Core checkout containing that commit. Authenticate Docker to private GHCR with read:packages, then rerun scrollsdk setup policy-prepare.'})
  }

  const sourceRepo = path.resolve(root, selection.sourceRepo)
  const output = localPath(root, POLICY_OUTPUT)
  if (fs.existsSync(output)) {
    // An export from before this check may predate core #1712; it must be rebuilt, not reused.
    assertPolicyReaderFix(sourceRepo, selection.expectedCoreRevision, run)
  } else {
    await command(['cubesigner-policy', 'build', '--compiler-image', selection.compilerImage, '--expected-core-revision', selection.expectedCoreRevision, '--output', output, '--source-repo', sourceRepo])
  }

  // Reconcile a successful export followed by an interrupted workflow checkpoint.
  // Never overwrite an artifact or treat directory existence alone as success.
  const receiptFile = proofRegularFile(path.join(output, 'build-receipt.json'))
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'))
  const wasmFile = proofRegularFile(path.join(output, 'cubesigner_verifier_policy.wasm'), 128 * 1024 * 1024)
  const wasm = fs.readFileSync(wasmFile)
  const hash = proofFileHash(wasmFile)
  const checksum = fs.readFileSync(proofRegularFile(`${wasmFile}.sha256`, 1024), 'utf8')
  if (receipt.schema !== POLICY_BUILD_RECEIPT_SCHEMA || receipt.compilerImage !== selection.compilerImage
    || receipt.coreRevision !== selection.expectedCoreRevision || receipt.wasm?.path !== path.basename(wasmFile)
    || receipt.wasm?.sha256 !== hash || receipt.wasm?.sizeBytes !== wasm.length
    || checksum !== `${hash}  ${path.basename(wasmFile)}\n`
    || !wasm.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]))) {
    throw new Error('Existing CubeSigner policy output does not match its pinned compiler and verified build receipt; inspect it before resuming')
  }

  writeJson(localPath(root, '.data/cubesigner-policy-governance-handoff.json'), {
    buildReceipt: {path: `${POLICY_OUTPUT}/build-receipt.json`, sha256: proofFileHash(receiptFile)},
    compilerImage: selection.compilerImage,
    coreRevision: selection.expectedCoreRevision,
    instructions: [
      'Submit this artifact and its build provenance through the approved governance tooling. This file is a build handoff, not approval or attachment evidence.',
      'Publish a policy version; propose attaching that exact version while preserving RequireRoleSession. Council members independently reproduce and compare the Wasm hash before approval.',
      'Prepare expected inputs using setup cubesigner-policy prepare-input and prepare, then continue setup proof-publish. Complete external attachment and fresh verify-activation before installing the signer. See docs/cubesigner-preparation.md. Preserve frozen intent and genesis.',
    ],
    schema: 'scrollsdk/cubesigner-policy-governance-handoff/v1',
    status: 'built-not-published-or-attached',
    wasm: {path: `${POLICY_OUTPUT}/${path.basename(wasmFile)}`, sha256: hash},
  })
}
