import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { buildDiffView, patchRenderers, type FileChangeRecord } from "./diff-view";

const APPLY_PATCH_BINARY_ENV = "PI_CODEX_APPLY_PATCH_HELPER_BIN";
const BUNDLED_APPLY_PATCH_BINARY = fileURLToPath(new URL("./bin/pi-apply-patch", import.meta.url));
const DEVELOPMENT_APPLY_PATCH_BINARY = fileURLToPath(new URL("./.build/bin/pi-apply-patch", import.meta.url));
const APPLY_PATCH_TOOL_NAME = "apply_patch";
const OPENAI_CODEX_PROVIDER = "openai-codex";
const TOOLS_DISABLED_FOR_CODEX = ["write", "edit"] as const;
const RESTORE_ENTRY = "codex-apply-patch:restore-tools";

// Copied unchanged from OpenAI Codex at c22a06c18070c3e33bd2648c7210a00a2a9f6f80:
// codex-rs/core/assets/tools/apply_patch.lark (Apache-2.0).
const APPLY_PATCH_LARK_GRAMMAR = String.raw`start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF`;

const APPLY_PATCH_PARAMETERS = Type.Object(
  {
    patch: Type.String({ description: "Complete Codex-format patch text." }),
  },
  { additionalProperties: false },
);

type ApplyPatchProcessOutput = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  terminationSignal: NodeJS.Signals | null;
};

const CHANGE_RECORD = Type.Object({
  exact: Type.Boolean(),
  operations: Type.Array(Type.Union([
    Type.Object({
      operation: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("delete")]),
      path: Type.String(),
    }, { additionalProperties: false }),
    Type.Object({
      operation: Type.Literal("move"),
      path: Type.String(),
      moveTo: Type.String(),
    }, { additionalProperties: false }),
  ])),
}, { additionalProperties: false });

const HELPER_RESPONSE = Type.Object({
  version: Type.Literal(2),
  stdout: Type.String(),
  stderr: Type.String(),
  exitCode: Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2)]),
  changes: Type.Union([Type.Null(), CHANGE_RECORD]),
  fileChanges: Type.Union([Type.Null(), Type.Object({
    exact: Type.Boolean(),
    operations: Type.Array(Type.Object({
      path: Type.String(),
      before: Type.Union([Type.Null(), Type.String()]),
      after: Type.Union([Type.Null(), Type.String()]),
    }, { additionalProperties: false })),
    moves: Type.Array(Type.Object({
      path: Type.String(),
      moveTo: Type.String(),
    }, { additionalProperties: false })),
  }, { additionalProperties: false })]),
}, { additionalProperties: false });

type ChangeRecord = Static<typeof CHANGE_RECORD>;
type ApplyPatchOutput = ApplyPatchProcessOutput & {
  changes: ChangeRecord | null;
  fileChanges: FileChangeRecord | null;
  protocolError?: string;
  transportStdout?: string;
};

function decodeOutput(output: ApplyPatchProcessOutput): ApplyPatchOutput {
  try {
    const response: unknown = JSON.parse(output.stdout);
    if (!Check(HELPER_RESPONSE, response) ||
      output.terminationSignal !== null || response.exitCode !== output.exitCode || output.stderr !== "") {
      throw new Error("Missing or inconsistent helper response.");
    }
    return {
      ...output, stdout: response.stdout, stderr: response.stderr,
      changes: response.changes, fileChanges: response.fileChanges,
    };
  } catch (error) {
    return {
      ...output,
      stdout: "",
      changes: null,
      fileChanges: null,
      protocolError: String(error),
      transportStdout: output.stdout,
    };
  }
}

function failureState(changes: ChangeRecord | null): string {
  if (changes === null) {
    return "\n\nCould not determine which changes were applied.\n" +
      "Files may have changed. Inspect affected files before retrying.";
  }
  const labels = { add: "Wrote", update: "Updated", delete: "Deleted", move: "Moved" };
  const operations = changes.operations.map((change) => {
    const source = JSON.stringify(change.path);
    return `- ${labels[change.operation]}: ${source}` +
      (change.operation === "move" ? ` -> ${JSON.stringify(change.moveTo)}` : "");
  });
  const summary = operations.length > 0
    ? "Changes already applied (in execution order):\n" + operations.join("\n")
    : "No confirmed file changes were recorded.";
  return "\n\n" + summary + (changes.exact ? "" :
    "\nThe change record may be incomplete. Other changes may have occurred.\n" +
    "Inspect affected files before retrying.");
}

function resolveApplyPatchBinary(): string {
  return process.env[APPLY_PATCH_BINARY_ENV] ||
    (existsSync(BUNDLED_APPLY_PATCH_BINARY) ? BUNDLED_APPLY_PATCH_BINARY : DEVELOPMENT_APPLY_PATCH_BINARY);
}

function requireSupportedPlatform(): void {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("This package supports macOS arm64 only.");
  }
}

function restoredEditTools(pi: ExtensionAPI, ctx: ExtensionContext, reload: boolean): string[] | undefined {
  const active = pi.getActiveTools();
  if (TOOLS_DISABLED_FOR_CODEX.some(tool => active.includes(tool))) return;

  const branch = ctx.sessionManager.getBranch().reverse();
  const saved = branch.find(entry => entry.type === "custom" && entry.customType === RESTORE_ENTRY);
  if (saved?.type === "custom") {
    return active.includes(APPLY_PATCH_TOOL_NAME) ? saved.data as string[] : undefined;
  }

  // Legacy sessions may already have switched away from Codex and lost all three tools.
  let patchWasActive = active.includes(APPLY_PATCH_TOOL_NAME) || reload;
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "system") continue;
    const { toolsAdded, toolsRemoved } = entry.message;
    if (toolsRemoved?.some(tool => tool.name === APPLY_PATCH_TOOL_NAME)) patchWasActive = true;
    const removed = TOOLS_DISABLED_FOR_CODEX.filter(name => toolsRemoved?.some(tool => tool.name === name));
    if (!toolsAdded?.some(tool => tool.name === APPLY_PATCH_TOOL_NAME)) {
      if (removed.length) return;
      continue;
    }
    if (!patchWasActive) return;
    if (removed.length) return removed;
    const defaults = SettingsManager.inMemory({ defaultTools: pi.getSettings().defaultTools }).getDefaultTools();
    return TOOLS_DISABLED_FOR_CODEX.filter(name => !defaults || defaults.includes(name));
  }
}

function syncToolsForProvider(
  pi: ExtensionAPI,
  model: { provider: string } | undefined,
  restoreTools: string[] | undefined,
  helperAvailable: boolean,
): string[] | undefined {
  const activeTools = new Set(pi.getActiveTools());
  if (model?.provider === OPENAI_CODEX_PROVIDER) {
    const previousActive = restoreTools ?? TOOLS_DISABLED_FOR_CODEX.filter(tool => activeTools.has(tool));
    if (!restoreTools) pi.appendEntry(RESTORE_ENTRY, previousActive);
    for (const tool of TOOLS_DISABLED_FOR_CODEX) activeTools.delete(tool);
    if (helperAvailable) activeTools.add(APPLY_PATCH_TOOL_NAME);
    else activeTools.delete(APPLY_PATCH_TOOL_NAME);
    pi.setActiveTools([...activeTools]);
    return previousActive;
  }

  activeTools.delete(APPLY_PATCH_TOOL_NAME);
  for (const tool of restoreTools ?? []) activeTools.add(tool);
  pi.setActiveTools([...activeTools]);
  return undefined;
}

function runCodexApplyPatch(
  patch: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<ApplyPatchProcessOutput> {
  const executable = resolveApplyPatchBinary();

  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], {
      cwd,
      env: { ...process.env, PI_CODEX_APPLY_PATCH_PROTOCOL: "2" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      callback();
    };
    const abort = () => {
      child.kill("SIGTERM");
    };

    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    // A child that exits early can close stdin before the patch has been fully written.
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (exitCode, terminationSignal) =>
      finish(() =>
        resolve({
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          exitCode,
          terminationSignal,
        }),
      ),
    );

    child.stdin.end(patch, "utf8");
  });
}

export default function registerCodexApplyPatchHelper(pi: ExtensionAPI): void {
  let toolsToRestore: string[] | undefined;
  const syncForModel = (model: { provider: string } | undefined, ctx: ExtensionContext) => {
    let helperAvailable = true;
    if (model?.provider === OPENAI_CODEX_PROVIDER) {
      const executable = resolveApplyPatchBinary();
      try {
        requireSupportedPlatform();
        accessSync(executable, constants.X_OK);
        if (!statSync(executable).isFile()) throw new Error("Not a regular file.");
      } catch (error) {
        helperAvailable = false;
        ctx.ui.notify(
          `apply_patch is unavailable: ${executable}\n${String(error)}\n` +
            `On macOS arm64, reinstall the package or run npm run build in a source checkout, then restart Pi.`,
          "error",
        );
      }
    }
    toolsToRestore = syncToolsForProvider(pi, model, toolsToRestore, helperAvailable);
  };

  pi.on("session_start", (event, ctx) => {
    toolsToRestore = restoredEditTools(pi, ctx, event.reason === "reload");
    syncForModel(ctx.model, ctx);
  });
  pi.on("model_select", (event, ctx) => syncForModel(event.model, ctx));

  pi.registerTool({
    name: APPLY_PATCH_TOOL_NAME,
    defaultActive: false,
    label: APPLY_PATCH_TOOL_NAME,
    description:
      "The `apply_patch` tool can be used to edit files. When calling this tool directly, " +
      "supply the patch as FREEFORM text, without a JSON wrapper. " +
      "In codemode, call tools.apply_patch({ patch }) with patch as a string.",
    promptSnippet: "Apply freeform patches to add, update, move, or delete files",
    promptGuidelines: [
      "Use `apply_patch` for local file edits.",
      "Do not create or edit files with `cat` or other shell write tricks.",
      "Formatting commands and bulk mechanical rewrites do not need `apply_patch`.",
      "A failed `apply_patch` may have applied some operations. Use its completed-operations summary when recovering; do not blindly replay completed operations. If the change record is incomplete or unavailable, inspect affected files before retrying.",
    ],
    parameters: APPLY_PATCH_PARAMETERS,
    constrainedSampling: {
      type: "grammar",
      variants: { openai_lark: APPLY_PATCH_LARK_GRAMMAR },
    },
    executionMode: "sequential",
    ...patchRenderers,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (ctx.model?.provider !== OPENAI_CODEX_PROVIDER) {
        throw new Error(`apply_patch is only available for the ${OPENAI_CODEX_PROVIDER} provider.`);
      }
      requireSupportedPlatform();
      if (signal?.aborted) throw new Error("apply_patch was cancelled before it started.");
      let output: ApplyPatchOutput;
      try {
        output = decodeOutput(await runCodexApplyPatch(params.patch, ctx.cwd, signal));
      } catch (error) {
        output = {
          stdout: "",
          stderr: String(error),
          exitCode: null,
          terminationSignal: null,
          changes: null,
          fileChanges: null,
          protocolError: "The helper did not return an execution record.",
        };
      }
      const isError = output.exitCode !== 0 || output.terminationSignal !== null || !!output.protocolError;
      // Pi inserts a newline between text blocks; keep the streams separate in details.
      const content = [{
        type: "text" as const,
        text: output.stdout + output.stderr +
          (output.protocolError ? "\nThe helper did not return a valid execution report.\n" : "") +
          (isError ? failureState(output.changes) : ""),
      }];
      const { fileChanges, ...details } = output;
      let diffView = null;
      let diffError: string | undefined;
      try {
        diffView = fileChanges ? buildDiffView(fileChanges) : null;
      } catch (error) {
        // Rendering data must not turn an applied patch into an execution failure.
        diffError = String(error);
      }
      return {
        content,
        details: { ...details, diffView, ...(diffError ? { diffError } : {}) },
        isError,
      };
    },
  });
}
