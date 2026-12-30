import * as core from "@actions/core";
import * as fs from "fs";
import * as path from "path";
import { execFileSync, execSync } from "child_process";
import * as semver from "semver";
import type { ExtensionUpdate, ApplyUpdatesResult } from "./types.js";
import { updateManifestSource, readExtensionManifest } from "./extensions.js";
import { QUARTO_EXTENSIONS_DIR } from "./constants.js";
import { groupCopies } from "./updates.js";
import { validateExtensionSource } from "./validation.js";

/**
 * Gets the installed Quarto CLI version
 * @returns The Quarto version string or null if unavailable
 */
export function getQuartoVersion(): string | null {
	try {
		const output = execSync("quarto --version", {
			stdio: "pipe",
			encoding: "utf-8",
		});
		return output.trim();
	} catch (error) {
		core.error(`Quarto CLI is not available: ${error}`);
		return null;
	}
}

/**
 * Checks whether the installed Quarto version satisfies a required version
 * @param quartoVersion The installed Quarto version
 * @param requiredVersion The minimum required Quarto version from extension manifest
 * @returns True if the installed version satisfies the requirement
 */
function satisfiesQuartoRequirement(quartoVersion: string, requiredVersion: string): boolean {
	const installed = semver.coerce(quartoVersion);
	const required = semver.coerce(requiredVersion);

	if (!installed || !required) {
		return true;
	}

	return semver.gte(installed, required);
}

/**
 * Recursively gets all files in a directory
 * @param dirPath Directory path to scan
 * @returns Array of file paths
 */
function getAllFilesInDirectory(dirPath: string): string[] {
	const files: string[] = [];

	if (!fs.existsSync(dirPath)) {
		return files;
	}

	const entries = fs.readdirSync(dirPath, { withFileTypes: true });

	for (const entry of entries) {
		const fullPath = path.join(dirPath, entry.name);

		if (entry.isDirectory()) {
			files.push(...getAllFilesInDirectory(fullPath));
		} else if (entry.isFile()) {
			files.push(fullPath);
		}
	}

	return files;
}

/**
 * Extracts a meaningful error message from a child process failure.
 * Checks stderr, then stdout, then falls back to the error message.
 * @param error The caught error from the child process
 * @returns A descriptive error string
 */
function extractExecError(error: unknown): string {
	if (error instanceof Error && "stderr" in error) {
		const execError = error as Error & { stderr?: unknown; stdout?: unknown };
		const stderr = String(execError.stderr ?? "").trim();
		if (stderr) {
			return stderr;
		}
		const stdout = String(execError.stdout ?? "").trim();
		if (stdout) {
			return stdout;
		}
	}
	return error instanceof Error ? error.message : String(error);
}

/**
 * Ensures Quarto CLI is available and returns its version
 * @returns The installed Quarto version string
 * @throws Error if Quarto CLI is not available
 */
function requireQuartoVersion(): string {
	const quartoVersion = getQuartoVersion();

	if (!quartoVersion) {
		const errorMessage =
			"Quarto CLI is not available. Please install Quarto before running this action.\n" +
			"In GitHub Actions, add this step before using quarto-extensions-updater:\n" +
			"  - name: Setup Quarto\n" +
			"    uses: quarto-dev/quarto-actions/setup@v2\n" +
			"    with:\n" +
			'      version: "release"';
		core.error(errorMessage);
		throw new Error("Quarto CLI is not available");
	}

	core.info(`Installed Quarto version: ${quartoVersion}`);
	return quartoVersion;
}

/**
 * Reads the commit checked out in the workspace
 * @param workspacePath The workspace root
 * @returns The commit SHA, or null when the workspace is not a git checkout
 */
export function getCheckedOutSha(workspacePath: string): string | null {
	try {
		const output = execSync("git rev-parse HEAD", { cwd: workspacePath, stdio: "pipe", encoding: "utf-8" });
		return output.trim();
	} catch (error) {
		core.debug(`Could not read the checked-out commit in ${workspacePath}: ${error}`);
		return null;
	}
}

/**
 * Derives the working directory for running `quarto add` based on the manifest path.
 * Returns the parent directory of the last `_extensions` segment so that `quarto add`
 * replaces the extension in place, including one embedded inside another extension.
 * @param manifestPath Absolute path to the extension manifest file
 * @returns The directory to use as cwd for `quarto add`
 */
export function deriveQuartoAddCwd(manifestPath: string): string {
	const parts = manifestPath.split(path.sep);
	const extensionsIndex = parts.lastIndexOf(QUARTO_EXTENSIONS_DIR);
	if (extensionsIndex <= 0) {
		return process.cwd();
	}
	return parts.slice(0, extensionsIndex).join(path.sep);
}

/**
 * Counts how many extensions a manifest is nested in, so a parent sorts before what it embeds
 */
function nestingDepth(update: ExtensionUpdate): number {
	return update.manifestPath.split(path.sep).filter((part) => part === QUARTO_EXTENSIONS_DIR).length;
}

/**
 * Applies extension updates using Quarto CLI
 * @param updates Array of updates to apply
 * @returns Result containing modified files and any skipped updates
 */
export function applyUpdates(updates: ExtensionUpdate[]): ApplyUpdatesResult {
	const quartoVersion = requireQuartoVersion();

	const updatedDirs: string[] = [];
	const skippedUpdates: ApplyUpdatesResult["skippedUpdates"] = [];

	// Apply a parent extension before the extensions it embeds, so its `quarto add` cannot overwrite them
	const orderedUpdates = [...updates].sort((a, b) => nestingDepth(a) - nestingDepth(b));

	for (const update of orderedUpdates) {
		try {
			validateExtensionSource(update.repositoryName, update.latestVersion, update.nameWithOwner);
			const source = `${update.repositoryName}@${update.latestVersion}`;
			const quartoAddCwd = deriveQuartoAddCwd(update.manifestPath);
			core.info(`Running: quarto add ${source} --no-prompt (cwd: ${quartoAddCwd})`);

			// No shell, so no part of the source can be read as a command
			const output = execFileSync("quarto", ["add", source, "--no-prompt"], {
				cwd: quartoAddCwd,
				stdio: "pipe",
				encoding: "utf-8",
			});

			if (output) {
				core.info(output.trim());
			}

			core.info(`Successfully updated ${update.nameWithOwner} to ${update.latestVersion}`);

			// Check quarto-required in the updated manifest
			const updatedManifest = readExtensionManifest(update.manifestPath);
			if (updatedManifest?.quartoRequired) {
				if (!satisfiesQuartoRequirement(quartoVersion, updatedManifest.quartoRequired)) {
					const reason =
						`Extension requires Quarto >= ${updatedManifest.quartoRequired} ` +
						`but installed version is ${quartoVersion}`;
					core.warning(`Skipping ${update.nameWithOwner}: ${reason}`);
					skippedUpdates.push({ update, reason });
					continue;
				}
			}

			updateManifestSource(update.manifestPath, source);

			updatedDirs.push(path.dirname(update.manifestPath));
		} catch (error) {
			const reason = `Failed to update: ${extractExecError(error)}`;
			core.warning(`Skipping ${update.nameWithOwner}: ${reason}`);
			skippedUpdates.push({ update, reason });
		}
	}

	// List files only once every update has run, as a later `quarto add` can replace an earlier extension's embedded copy
	const modifiedFiles = new Set<string>();
	for (const extensionDir of updatedDirs) {
		const extensionFiles = getAllFilesInDirectory(extensionDir);
		extensionFiles.forEach((file) => modifiedFiles.add(file));
		core.info(`Tracked ${extensionFiles.length} file(s) in ${extensionDir}`);
	}

	return { modifiedFiles: [...modifiedFiles], skippedUpdates };
}

/**
 * Creates a branch name for the update PR
 * @param updates Array of updates
 * @param branchPrefix Prefix for the branch name (will be separated with /)
 * @returns Branch name
 */
export function createBranchName(updates: ExtensionUpdate[], branchPrefix = "chore/quarto-extensions"): string {
	const timestamp = new Date().toISOString().split("T")[0].replace(/-/g, "");
	const prefix = branchPrefix.length === 0 ? "chore/quarto-extensions" : branchPrefix;

	const extensions = groupCopies(updates);
	if (extensions.length === 1) {
		const update = extensions[0][0];
		const safeName = update.nameWithOwner.replace(/\//g, "-");
		return `${prefix}/update-${safeName}-${update.latestVersion}`;
	}

	return `${prefix}/update-extensions-${timestamp}`;
}

/**
 * Creates a commit message for the updates
 * @param updates Array of updates
 * @param prefix Prefix for the commit message (default: "chore(deps):")
 * @returns Commit message
 */
export function createCommitMessage(updates: ExtensionUpdate[], prefix = "chore(deps):"): string {
	const extensions = groupCopies(updates);
	if (extensions.length === 1) {
		const copies = extensions[0];
		const update = copies[0];
		return `${prefix} update ${update.nameWithOwner} extension to ${update.latestVersion}

Updates ${update.nameWithOwner} from ${currentVersions(copies)} to ${update.latestVersion}.

Release notes: ${update.releaseUrl}`;
	}

	const title = `${prefix} update ${extensions.length} Quarto extensions`;
	const body = extensions
		.map((copies) => `- ${copies[0].nameWithOwner}: ${currentVersions(copies)} → ${copies[0].latestVersion}`)
		.join("\n");

	return `${title}\n\n${body}`;
}

/**
 * Lists the distinct current versions of an extension's copies
 */
function currentVersions(copies: ExtensionUpdate[]): string {
	return [...new Set(copies.map((copy) => copy.currentVersion))].join(", ");
}

/**
 * Validates that files were actually modified
 * @param filePaths Array of file paths to check
 * @returns True if all files exist
 */
export function validateModifiedFiles(filePaths: string[]): boolean {
	for (const filePath of filePaths) {
		if (!fs.existsSync(filePath)) {
			core.error(`Modified file not found: ${filePath}`);
			return false;
		}
	}
	return true;
}
