<p align="center">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white" />
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22.x-339933?style=flat-square&logo=nodedotjs&logoColor=white" />
  <img alt="OpenAPI" src="https://img.shields.io/badge/OpenAPI-3.x-6BA539?style=flat-square&logo=openapiinitiative&logoColor=white" />
  <img alt="Multi-Agent" src="https://img.shields.io/badge/Architecture-Multi--Agent-7B61FF?style=flat-square" />
  <img alt="LLM" src="https://img.shields.io/badge/AI-LLM--Powered-412991?style=flat-square&logo=openai&logoColor=white" />
  <img alt="AST Analysis" src="https://img.shields.io/badge/Analysis-AST--Based-00897B?style=flat-square" />
  <img alt="Automated Repair" src="https://img.shields.io/badge/Program%20Repair-Automated-F59E0B?style=flat-square" />
  <img alt="Jest" src="https://img.shields.io/badge/Testing-Jest-C21325?style=flat-square&logo=jest&logoColor=white" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-00599C?style=flat-square" />
</p>

# APAR Framework

**Multi-Agent Framework for Automated Program Repair and Adaptive Maintenance in Client Applications**

APAR (Automated Program Analysis and Repair) is a research-oriented framework for investigating how coordinated software agents can detect API contract changes, identify their impact on a TypeScript client application, generate candidate code repairs, and evaluate those repairs through an iterative verification loop.

The framework is designed around a specific maintenance problem: a client application may become incompatible when the API contract it consumes changes. Rather than treating every resulting issue as an isolated compiler error, APAR compares API specifications, structures relevant changes, traces their impact into client source code, and uses an agent-coordinated workflow to propose and assess repairs.

> **Research and implementation status:** APAR is an evolving research prototype. The presence of an agent, pipeline stage, test, or execution artifact in the repository does not by itself establish that the complete workflow has been validated across representative real-world projects. Results must be interpreted from recorded runs and reproducible evaluations.

---

## 1. Research Context

### 1.1 Problem

Client applications depend on external API contracts. When an API evolves, changes to operations, parameters, request or response schemas, and related definitions can invalidate assumptions embedded in the client code.

The resulting maintenance work can involve several distinct tasks:

- Detecting and characterizing changes between API specification versions.
- Determining which client-side symbols and source locations may be affected.
- Producing a candidate modification that addresses the identified incompatibility.
- Checking whether the proposed modification is syntactically and type-wise acceptable.
- Using verification feedback to refine a candidate repair when the first attempt is insufficient.

These tasks are related, but they are not identical. APAR separates them into specialized stages and coordinates their outputs through a shared execution context.

### 1.2 Research Objective

The project investigates a **multi-agent framework for automated program repair and adaptive maintenance in client applications**. Its intended contribution is the coordination of specialized analysis, localization, repair, and verification responsibilities in a controlled workflow.

The implementation currently focuses on API contract evolution and its impact on TypeScript-based client code, using OpenAPI specifications as the contract representation.

### 1.3 Scope

The current implementation is centered on:

- Comparing two versions of an OpenAPI specification.
- Identifying and validating breaking-change records.
- Mapping detected changes to relevant client-side code locations.
- Generating candidate patches with an LLM-backed repair component.
- Applying patches under guard and rollback controls.
- Evaluating the modified workspace with TypeScript validation and optional regression tests.
- Repeating the repair-and-verification cycle within configured execution budgets.

APAR does **not** claim that every API change can be repaired automatically, that every generated patch is semantically correct, or that a successful type check proves business-level correctness. The framework produces and evaluates candidate repairs; final adoption and integration remain subject to human engineering judgment.

---

## 2. Architecture Overview

APAR uses an orchestrator to coordinate four specialized agents. Supporting components provide deterministic analysis, patch safety, execution isolation, resource accounting, and artifact logging.

<div style="text-align: center">

```mermaid
flowchart TD
    A["Previous OpenAPI Specification"] --> B["Updated OpenAPI Specification"]
    B --> C

    subgraph SA["Spec Analysis Agent"]
        C["Diff + Record Building<br/>Optional LLM Classifier"]
    end

    C -->|Breaking-change records| D

    subgraph LA["Localization Agent"]
        D["AST / Symbol Tracking<br/>Impacted Code Locations"]
    end

    D -->|Locations + Context| E

    subgraph PA["Patch Agent"]
        E["Candidate Patch"]
    end

    E --> F

    subgraph PE["Patch Execution"]
        F["Guard / Snapshot<br/>Apply / Rollback"]
    end

    F --> G

    subgraph VA["Verification Agent"]
        G["TypeScript Validation<br/>Optional Tests<br/>Error Interpretation"]
    end

    G --> H{"Verified?"}
    H -->|Yes| I["End the run"]
    H -->|No| J["Feedback for next<br/>repair iteration"]
    J --> E

    %% Pastel color styling
    classDef spec fill:#E8F4FD,stroke:#7FB3D5,stroke-width:2px,color:#2C3E50
    classDef agent fill:#FDEBD0,stroke:#F0B27A,stroke-width:2px,color:#5D4037
    classDef exec fill:#E8F8F5,stroke:#76D7C4,stroke-width:2px,color:#1B4F72
    classDef decision fill:#F4ECF7,stroke:#BB8FCE,stroke-width:2px,color:#4A235A
    classDef success fill:#E9F7EF,stroke:#82E0AA,stroke-width:2px,color:#1E8449
    classDef feedback fill:#FDEDEC,stroke:#F1948A,stroke-width:2px,color:#922B21

    class A,B spec
    class C,D,E,G agent
    class F exec
    class H decision
    class I success
    class J feedback
```

</div>

The diagram represents the principal execution flow. The orchestrator also performs baseline checks, manages workspace isolation, enforces execution budgets, and records artifacts.

### 2.1 Spec Analysis Agent

**Responsibility:** identify and structure changes between the old and new API specifications.

The agent uses the `DiffRunner` to compare the two specification files. The resulting changes are processed by `RecordValidator` to create structured breaking-change records. When enabled and permitted by the resource budget, `ChangeClassifier` uses the configured LLM provider to classify changes. Validation and deduplication are applied before records are placed in shared state.

**Main output:** validated and deduplicated `BCRecord` items, together with change counts and classifier metadata.

**Important implementation detail:** the stage has a heuristic/deterministic path and an optional LLM-assisted classification path. If classification fails or is skipped because of the budget, the implementation can fall back to heuristic records.

### 2.2 Localization Agent

**Responsibility:** locate client-side code that may be affected by the detected changes.

The agent uses `SymbolTracker` and TypeScript project information to trace relevant symbols and references in the client workspace. It creates a mapping between breaking-change records and source locations, and extracts bounded source snippets for downstream processing. TypeScript compiler errors can be used as auxiliary localization seeds when symbol-based localization does not produce slices.

**Main output:** a change-to-location mapping, normalized location records, contextual source slices, and a total location count.

**Execution model:** localization is implemented as a deterministic analysis stage; it is not itself an LLM generation stage.

### 2.3 Patch Agent

**Responsibility:** generate a candidate repair for the localized impact.

The agent delegates patch generation to the patch component, passing the breaking-change records, affected locations, and—when available—feedback from an earlier verification attempt. It records structured edits and patch metadata as iteration artifacts.

**Main output:** candidate patch text, structured search/replace edits, an optional explanation, and model/usage metadata.

The Patch Agent proposes modifications. Patch application is handled separately by the execution manager and its safety controls.

### 2.4 Verification Agent

**Responsibility:** evaluate the candidate repair and provide feedback when verification fails.

The agent runs TypeScript validation through `TypeValidator`. Regression tests can also be enabled through `TestRunner`. When relevant compiler errors remain, `ErrorInterpreter` can use the configured LLM provider to interpret the errors and produce repair feedback.

**Main output:** compiler status and errors, optional test results, a verification decision, and interpreted feedback when available.

A repair is considered verified by this stage only when the configured checks pass. If tests are disabled, the result must not be interpreted as evidence that regression tests passed.

---

## 3. Orchestration and Repair Cycle

The `Orchestrator` coordinates the workflow and maintains the shared execution state.

1. **Prepare the workspace and baseline.** An isolated working copy is prepared according to the configured isolation mode. The baseline stage regenerates or checks the relevant generated types and evaluates the initial TypeScript state.
2. **Analyze API specifications.** The Spec Analysis Agent compares the old and new OpenAPI documents and produces breaking-change records.
3. **Localize impact.** The Localization Agent traces those records into the client codebase and builds the affected-location map.
4. **Generate a candidate repair.** The Patch Agent uses the records, locations, and any previous feedback to generate a patch.
5. **Guard and apply.** `PatchExecutionManager` coordinates patch safety checks, snapshots, application, and rollback behavior.
6. **Verify.** The Verification Agent runs TypeScript validation and, when enabled, the configured regression-test command.
7. **Iterate or stop.** If verification does not succeed, available feedback is passed into the next repair iteration. The process stops when verification succeeds, a configured limit is reached, or an execution condition prevents further work.

### 3.1 Execution Controls

The implementation includes several controls intended to make experiments safer and more observable:

- **Iteration limit:** bounds the number of repair attempts.
- **Token budget:** limits LLM usage tracked by the shared budget.
- **Time budget:** limits the allowed execution duration.
- **Patch guards:** validate candidate modifications before application.
- **Snapshots and rollback:** support recovery from unsuccessful patch application or iterations.
- **Workspace isolation:** supports running against a separate working copy rather than directly modifying the source repository.
- **Artifacts and logs:** retain stage-level events, iteration outputs, and run summaries.

These controls reduce operational risk but do not guarantee that every possible repository state or patch failure can be recovered automatically.

---

## 4. Repository Structure

The repository is organized around the framework core, its tests, and command-line entry points.

<details open>
<summary><b>📁 apar-framework/</b></summary>

<details open>
<summary style="padding-left: 20px;">📁 core/</summary>

<details open>
<summary style="padding-left: 40px;">📁 src/</summary>

<details>
<summary style="padding-left: 60px;">📁 agents/</summary>

<p style="padding-left: 80px;margin-bottom: 0;">📄 SpecAnalysisAgent.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 LocalizationAgent.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 PatchAgent.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 VerificationAgent.ts</p>

</details>

<details>
<summary style="padding-left: 60px;">📁 components/</summary>

<p style="padding-left: 80px;margin-bottom: 0;">📄 DiffRunner.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 ChangeClassifier.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 RecordValidator.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 SymbolTracker.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 PatchAgent.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 PatchGuard.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 PatchApplier.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 TypeValidator.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 TestRunner.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 ErrorInterpreter.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 TypeRegenerator.ts</p>

</details>

<details>
<summary style="padding-left: 60px;">📁 kernel/</summary>

<p style="padding-left: 80px;margin-bottom: 0;">📄 Agent.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 Artifacts.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 Budget.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 Logger.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 State.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 WorkspaceManager.ts</p>

</details>

<details>
<summary style="padding-left: 60px;">📁 llm/</summary>

<p style="padding-left: 80px;margin-bottom: 0;">📄 LLMProvider.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 MockLLMProvider.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 OpenAICompatibleProvider.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 TarsLLMProvider.ts</p>

</details>

<details>
<summary style="padding-left: 60px;">📁 orchestrator/</summary>

<p style="padding-left: 80px;margin-bottom: 0;">📄 Orchestrator.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 OrchestratorTypes.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 BaselineRunner.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 PatchExecutionManager.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 SnapshotManager.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 WorkspaceIsolation.ts</p>

</details>

<details>
<summary style="padding-left: 60px;">📁 schemas/</summary>

<p style="padding-left: 80px;margin-bottom: 0;">📄 bc-record.schema.json</p>

</details>

<details>
<summary style="padding-left: 60px;">📁 cli/</summary>

<p style="padding-left: 80px;margin-bottom: 0;">📄 run-e2e.ts</p>
<p style="padding-left: 80px;margin-bottom: 0;">📄 run-batch.ts</p>

</details>

</details>

<details>
<summary style="padding-left: 40px;">📁 tests/</summary>

<p style="padding-left: 60px;margin-bottom: 0;">📄 ChangeClassifier.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 DiffRunner.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 ErrorInterpreter.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 Orchestrator.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 PatchAgent.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 PatchApplier.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 PatchGuard.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 RecordValidator.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 SymbolTracker.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 TestRunner.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 TypeRegenerator.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 TypeValidator.test.ts</p>
<p style="padding-left: 60px;margin-bottom: 0;">📄 ...</p>

</details>

</details>

<details>
<summary style="padding-left: 20px;">📁 data/</summary>

<details>
<summary style="padding-left: 40px;">📁 repos/</summary>

<p style="padding-left: 60px;margin-bottom: 0;"><i>(Client application repositories used in evaluation; normally ignored)</i></p>

</details>

<details>
<summary style="padding-left: 40px;">📁 scenarios/</summary>

<p style="padding-left: 60px;margin-bottom: 0;"><i>(API evolution scenarios and evaluation configurations)</i></p>

</details>

</details>

<details>
<summary style="padding-left: 20px;">📁 runs/</summary>

<p style="padding-left: 40px;margin-bottom: 0;"><i>(Execution artifacts — generated; normally ignored)</i></p>

</details>

<details>
<summary style="padding-left: 20px;">📁 workspaces/</summary>

<p style="padding-left: 40px;margin-bottom: 0;"><i>(Isolated working directories — generated; normally ignored)</i></p>

</details>

<p style="padding-left: 20px;margin-bottom: 0;">📄 .gitignore</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 .npmrc</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 jest.config.js</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 LICENSE</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 package.json</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 tsconfig.json</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 vite.config.js</p>

</details>

The supplied archive does not include the scenario/data directory referenced by the CLI defaults. Consequently, an end-to-end command requires a valid scenario directory or explicit paths to the necessary inputs.

---

## 5. Technology Stack

<table style="text-align: center">
  <thead>
    <tr>
      <th>Area</th>
      <th>Technology / implementation</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>Primary language</td>
      <td>TypeScript</td>
    </tr>
    <tr>
      <td>Runtime</td>
      <td>Node.js</td>
    </tr>
    <tr>
      <td>API contract format</td>
      <td>OpenAPI</td>
    </tr>
    <tr>
      <td>TypeScript source analysis</td>
      <td><code>ts-morph</code></td>
    </tr>
    <tr>
      <td>Schema/record validation</td>
      <td><code>ajv</code> and project validation logic</td>
    </tr>
    <tr>
      <td>LLM integration</td>
      <td>Provider abstraction</td>
    </tr>
    <tr>
      <td>Supported provider implementations</td>
      <td>Mock, OpenAI-compatible, TARS</td>
    </tr>
    <tr>
      <td>Type checking</td>
      <td>TypeScript compiler</td>
    </tr>
    <tr>
      <td>Test orchestration</td>
      <td>Jest and configurable project test command</td>
    </tr>
    <tr>
      <td>CLI execution</td>
      <td><code>ts-node</code></td>
    </tr>
    <tr>
      <td>Build</td>
      <td>TypeScript compiler (<code>tsc</code>)</td>
    </tr>
  </tbody>
</table>

The LLM integration is abstracted behind `LLMProvider`, allowing the orchestration logic to use different provider implementations. The OpenAI-compatible provider also supports configurable base URLs and environment-based configuration.

---

## 6. Requirements

Before running the project, make sure the environment has:

- Node.js compatible with the installed TypeScript/tooling dependencies.
- npm.
- Access to the required LLM endpoint when using a remote provider.
- A client repository suitable for the scenario.
- Old and new OpenAPI specification files.
- A generated TypeScript API-types file at the configured path, or a project setup that allows the baseline stage to generate it.

Install dependencies:

```bash
npm install
```

Create a local environment file when using a remote provider. Do not commit API keys or other credentials.

Example configuration:

```dotenv
# Select the default provider: mock, openai, or tars
APAR_PROVIDER=mock

# Optional default model
APAR_MODEL=

# OpenAI-compatible provider
OPENAI_API_KEY=
OPENAI_BASE_URL=
FREE_LLM_MODEL=

# Optional IranRouter configuration, if that endpoint is used
IRANROUTER_API_KEY=
IRANROUTER_HTTP_REFERER=
IRANROUTER_APP_TITLE=

# TARS provider
TARS_API_KEY=
TARS_BASE_URL=
TARS_MODEL=
```

Only set the variables required by the provider being used. The exact model identifier and endpoint must be valid for that provider.

---

## 7. Development Commands

The root `package.json` defines the following scripts:

<table style="text-align: center">
  <thead>
    <tr>
      <th>Command</th>
      <th>Purpose</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><code>npm run build</code></td>
      <td>Compile the TypeScript project</td>
    </tr>
    <tr>
      <td><code>npm run typecheck</code></td>
      <td>Run TypeScript checking without emitting build output</td>
    </tr>
    <tr>
      <td><code>npm test</code></td>
      <td>Run the Jest test suite</td>
    </tr>
    <tr>
      <td><code>npm run test:watch</code></td>
      <td>Run Jest in watch mode</td>
    </tr>
    <tr>
      <td><code>npm run verify</code></td>
      <td>Run type checking followed by tests</td>
    </tr>
    <tr>
      <td><code>npm run e2e:mock</code></td>
      <td>Execute the E2E CLI with the mock provider</td>
    </tr>
    <tr>
      <td><code>npm run e2e:openai</code></td>
      <td>Execute the E2E CLI with the OpenAI-compatible provider</td>
    </tr>
    <tr>
      <td><code>npm run e2e:tars</code></td>
      <td>Execute the E2E CLI with the TARS provider</td>
    </tr>
    <tr>
      <td><code>npm run batch:mock</code></td>
      <td>Execute batch scenarios with the mock provider</td>
    </tr>
    <tr>
      <td><code>npm run batch:openai</code></td>
      <td>Execute batch scenarios with the OpenAI-compatible provider</td>
    </tr>
    <tr>
      <td><code>npm run batch:tars</code></td>
      <td>Execute batch scenarios with the TARS provider</td>
    </tr>
  </tbody>
</table>

Start with static checks:

```bash
npm run typecheck
npm test
```

Or run both through:

```bash
npm run verify
```

These commands verify the code and tests available in the checkout. They do not, on their own, demonstrate successful repair of an external client project.

---

## 8. End-to-End Execution

The E2E CLI accepts a scenario directory and can also receive explicit paths.

A scenario directory is expected to contain:

<details open>
<summary><b>📁 my-scenario/</b></summary>

<details open>
<summary style="padding-left: 20px;">📁 client-repo/</summary>

<p style="padding-left: 40px;margin-bottom: 0;"><i>(Client application repository)</i></p>

</details>

<p style="padding-left: 20px;margin-bottom: 0;">📄 sample-openapi-old.yaml</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 sample-openapi-new.yaml</p>
<p style="padding-left: 20px;margin-bottom: 0;">📄 manifest.json <i>(optional)</i></p>

</details>

The optional manifest can define the input paths:

```json
{
  "id": "my-scenario",
  "repoPath": "data/scenarios/my-scenario/client-repo",
  "oldSpecPath": "data/scenarios/my-scenario/sample-openapi-old.yaml",
  "newSpecPath": "data/scenarios/my-scenario/sample-openapi-new.yaml",
  "generatedTypesPath": "src/generated-types.ts"
}
```

Run with the mock provider:

```bash
npm run e2e:mock -- --scenario data/scenarios/my-scenario
```

Run with an OpenAI-compatible provider:

```bash
npm run e2e:openai -- --scenario data/scenarios/my-scenario
```

The CLI also supports explicit input paths:

```bash
npx ts-node --transpile-only core/src/cli/run-e2e.ts \
  --provider mock \
  --repo data/scenarios/my-scenario/client-repo \
  --oldSpec data/scenarios/my-scenario/sample-openapi-old.yaml \
  --newSpec data/scenarios/my-scenario/sample-openapi-new.yaml \
  --types src/generated-types.ts
```

Useful execution options include:

<table style="text-align: center">
  <thead>
    <tr>
      <th>Option</th>
      <th>Description</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td><code>--provider</code></td>
      <td><code>mock</code>, <code>openai</code>, or <code>tars</code></td>
    </tr>
    <tr>
      <td><code>--scenario</code></td>
      <td>Scenario directory</td>
    </tr>
    <tr>
      <td><code>--repo</code></td>
      <td>Client repository path</td>
    </tr>
    <tr>
      <td><code>--oldSpec</code></td>
      <td>Previous OpenAPI specification</td>
    </tr>
    <tr>
      <td><code>--newSpec</code></td>
      <td>Updated OpenAPI specification</td>
    </tr>
    <tr>
      <td><code>--types</code></td>
      <td>Generated types path relative to the client repository</td>
    </tr>
    <tr>
      <td><code>--maxIterations</code></td>
      <td>Maximum repair iterations</td>
    </tr>
    <tr>
      <td><code>--maxTokens</code></td>
      <td>Token budget</td>
    </tr>
    <tr>
      <td><code>--maxTimeMs</code></td>
      <td>Time budget in milliseconds</td>
    </tr>
    <tr>
      <td><code>--model</code></td>
      <td>Default model identifier</td>
    </tr>
    <tr>
      <td><code>--model-spec</code></td>
      <td>Model override for specification analysis</td>
    </tr>
    <tr>
      <td><code>--model-loc</code></td>
      <td>Model override for localization configuration</td>
    </tr>
    <tr>
      <td><code>--model-patch</code></td>
      <td>Model override for patch generation</td>
    </tr>
    <tr>
      <td><code>--model-verify</code></td>
      <td>Model override for verification/error interpretation</td>
    </tr>
    <tr>
      <td><code>--classifier=false</code></td>
      <td>Disable LLM-assisted change classification</td>
    </tr>
    <tr>
      <td><code>--interpreter=false</code></td>
      <td>Disable LLM-assisted error interpretation</td>
    </tr>
    <tr>
      <td><code>--tests=true</code></td>
      <td>Enable the client project's regression-test command</td>
    </tr>
    <tr>
      <td><code>--outDir</code></td>
      <td>Custom output directory</td>
    </tr>
    <tr>
      <td><code>--runId</code></td>
      <td>Explicit run identifier</td>
    </tr>
  </tbody>
</table>

Example with bounded execution:

```bash
npm run e2e:mock -- \
  --scenario data/scenarios/my-scenario \
  --maxIterations 3 \
  --maxTokens 50000 \
  --maxTimeMs 60000 \
  --tests=true
```

The mock provider is useful for exercising provider-independent control flow and tests. It should not be treated as evidence of real LLM repair quality.

---

## 9. Batch Evaluation

The batch CLI discovers scenario subdirectories under `data/scenarios` by default. Each scenario can provide a `manifest.json` or `scenario.json` describing its repository and specification paths.

A manifest can include optional evaluation metadata:

```json
{
  "id": "scenario-001",
  "repoPath": "data/repos/scenario-001",
  "baseCommit": "optional-commit-reference",
  "oldSpecPath": "data/scenarios/scenario-001/openapi-old.yaml",
  "newSpecPath": "data/scenarios/scenario-001/openapi-new.yaml",
  "generatedTypesPath": "src/generated-types.ts",
  "maxIterations": 3,
  "split": "test",
  "synthetic": false
}
```

Example:

```bash
npm run batch:mock
```

Run selected scenarios:

```bash
npx ts-node --transpile-only core/src/cli/run-batch.ts \
  --provider mock \
  --ids scenario-001,scenario-002 \
  --maxIterations 3
```

The batch runner records scenario outcomes such as `resolved`, `failed`, `invalid_scenario`, and `infra_error`, along with iteration count, token usage, duration, and final diff path where available.

The batch runner is an execution facility, not an evaluation result. Research claims about repair effectiveness should be based on a defined dataset, controlled configurations, repeated runs where appropriate, and transparent outcome analysis.

---

## 10. Execution Artifacts

Runs are written under the configured runs directory. Depending on the execution path and stage, artifacts can include:

- Event logs (`events.jsonl`).
- Per-iteration patch/edit information.
- TypeScript validation output.
- Regression-test output when enabled.
- Serialized orchestration results.
- Final diffs and batch summaries.

The E2E CLI writes a JSON result file under `runs/<run-id>/` by default. The batch runner writes a `summary.jsonl` file for the batch and maintains per-scenario execution records.

These artifacts are intended to support debugging, reproducibility, and later research analysis. Preserve the run configuration alongside any results used in a thesis or report.

---

## 11. Safety, Isolation, and Operational Boundaries

APAR is designed to avoid treating an LLM-generated patch as trusted code.

- Candidate patches pass through guard logic before application.
- Patch execution is separated from patch generation.
- Snapshots and rollback mechanisms are used by the execution workflow.
- E2E execution configures temporary-copy isolation.
- Batch execution prepares scenario workspaces through `WorkspaceManager`.
- Iteration, token, and time budgets constrain execution.
- Verification results are recorded rather than inferred from patch generation alone.

**Operational recommendation:** run experiments on disposable copies of repositories, inspect generated diffs, and retain the original working tree. Enable regression tests only when the target project's test command is known to be safe and appropriate for the isolated workspace.

A successful TypeScript check establishes type-level validity under the configured compiler settings. It does not prove semantic equivalence, API behavior correctness, security, or business-rule preservation.

---

## 12. Current Limitations and Research Considerations

The following boundaries should be kept explicit when interpreting the implementation:

1. **API and client scope:** the current workflow is oriented toward OpenAPI-based API evolution and TypeScript client applications. It is not a general-purpose repair system for arbitrary languages and change types.
2. **Localization is evidence-based, not infallible:** symbol/reference analysis and compiler-error seeds can identify candidate locations, but may miss indirect or runtime-only dependencies.
3. **LLM output is a candidate:** generated patches can be incomplete, incorrect, or unsuitable for the intended behavior.
4. **Verification is bounded:** TypeScript validation and optional project tests cover only the checks that are configured and executed.
5. **Test execution is optional:** when regression tests are disabled or skipped, the run cannot claim regression-test success.
6. **Budgets affect behavior:** token, time, and iteration limits can stop a run before a repair is verified.
7. **External validity requires evaluation:** effectiveness must be established through reproducible experiments on a documented set of scenarios and suitable baselines.

The repository contains unit tests and E2E/batch execution infrastructure. Their existence should not be conflated with a completed empirical evaluation. Report only test and experiment outcomes that have actually been executed and recorded.

---

## 13. Research Evaluation

For a rigorous evaluation of the framework, useful measurements include:

- **Repair success rate:** proportion of eligible scenarios for which the configured verification criteria are satisfied.
- **Type-check success:** whether the repaired client passes TypeScript validation.
- **Regression-test success:** whether enabled project tests pass after repair.
- **Repair iterations:** number of patch-generation attempts required.
- **Token consumption:** total LLM token usage per scenario and per stage, where provider usage is available.
- **Execution time:** end-to-end duration and, where logged, stage duration.
- **Patch quality:** correctness and relevance of the generated changes, assessed against an explicit oracle or review protocol.
- **Failure categories:** analysis, localization, patch generation, patch application, verification, budget, and infrastructure failures.

Comparisons against a baseline should use the same scenarios, initial repository states, verification commands, and resource constraints. A comparison with a single-agent or alternative strategy should be implemented and measured rather than assumed from architectural differences.

---

## 14. Design Principles

The implementation follows several architectural principles:

- **Separation of concerns:** each agent owns a bounded responsibility.
- **Orchestrated collaboration:** the agents exchange structured outputs through a shared context and orchestrator.
- **Hybrid analysis:** deterministic source/specification analysis is combined with LLM-assisted classification, repair, and error interpretation where appropriate.
- **Controlled iteration:** repair attempts are bounded and use verification feedback.
- **Observable execution:** stage logs and artifacts expose the execution path and outcomes.
- **Provider abstraction:** LLM integration is separated from agent orchestration.
- **Conservative claims:** patch generation, patch application, and successful verification are treated as distinct events.

---

## 15. License

This project is distributed under the MIT License. See [`LICENSE`](LICENSE) for the full license text.

---

## 16. Project Status

APAR is an academic research prototype under active development. Its architecture and implementation are intended to support investigation of multi-agent automated program repair and adaptive maintenance in client applications.

For technical questions, implementation details, or research collaboration, use the repository's issue tracker.
