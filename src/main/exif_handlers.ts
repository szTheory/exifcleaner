import { app, ipcMain } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import type { Container } from "./container";
import { createValidatedHandler } from "./ipc/ipc_validation";
import { exifReadSchema, exifRemoveSchema } from "./ipc/ipc_schemas";
import { formatExifError } from "../domain";
import { generateCleanedPath } from "../domain/files/cleaned_path";
import {
	isRafFile,
	isRawFile,
	copyModeLeakCheckDemandOf,
	requiresVerifiedWrite,
} from "../domain/files/file_types";
import { refuseUnsafeRafWrite } from "../domain/files/file_processing_outcome";
import type { OutputTransactionFailure } from "./output_transaction";
import type { RemoveMetadataEvidence } from "../common/ipc_channels";

const DEV_XATTR_FAILURE_EVENT = "exifcleaner:dev-xattr-failure-path";

let devXattrFailurePath: string | undefined;
let devXattrFailureListener: ((filePath: unknown) => void) | undefined;

interface DevXattrFailureEventEmitter {
	on(event: string, listener: (filePath: unknown) => void): unknown;
	removeListener(event: string, listener: (filePath: unknown) => void): unknown;
}

export function setupExifHandlers({
	container,
}: {
	container: Container;
}): void {
	setupDevXattrFailureBridge();

	ipcMain.handle(
		"exif:read",
		createValidatedHandler(exifReadSchema, async (filePath) => {
			const result = await container.readMetadata.execute({ filePath });
			if (result.ok) {
				return result.value;
			}
			throw new Error(formatExifError(result.error));
		}),
	);

	ipcMain.handle(
		"exif:remove",
		createValidatedHandler(exifRemoveSchema, async (filePath) => {
			const settings = container.settings.get();
			if (isRafFile({ filename: filePath })) {
				return refuseUnsafeRafWrite({ filePath });
			}
			if (settings.removeXattrs && !settings.saveAsCopy) {
				const metadataResult = await container.readMetadata.execute({
					filePath,
				});
				if (
					metadataResult.ok &&
					Object.keys(metadataResult.value).length === 0
				) {
					return applyXattrPostcondition({
						container,
						actualOutputPath: filePath,
						wasForcedCopy: false,
						removeXattrs: true,
						wroteFile: false,
					});
				}
			}
			const isRaw = isRawFile({ filename: filePath });
			const wasForcedCopy = isRaw && !settings.saveAsCopy;
			const saveAsCopy = settings.saveAsCopy || wasForcedCopy;
			const outputMode: "copy" | "overwrite" = saveAsCopy
				? "copy"
				: "overwrite";
			const outputPath = saveAsCopy
				? generateCleanedPath({ filePath, exists: existsSync })
				: undefined;

			if (requiresVerifiedWrite({ filename: filePath, outputMode })) {
				const generatedPath =
					outputPath ?? generateMediaStagePath({ filePath });
				const leakCheckDemand = copyModeLeakCheckDemandOf({
					filename: filePath,
					outputMode,
				});
				const copyModeLeakCheck =
					leakCheckDemand !== undefined
						? {
								demand: leakCheckDemand,
								preserveOrientation: settings.preserveOrientation,
								preserveColorProfile: settings.preserveColorProfile,
								preserveResolution: settings.preserveResolution,
							}
						: undefined;
				const transactionResult = await container.outputTransaction.execute({
					filePath,
					generatedPath,
					commitPath: outputPath === undefined ? filePath : undefined,
					preserveOrientation: settings.preserveOrientation,
					preserveColorProfile: settings.preserveColorProfile,
					preserveResolution: settings.preserveResolution,
					preserveTimestamps: settings.preserveTimestamps,
					...(copyModeLeakCheck === undefined ? {} : { copyModeLeakCheck }),
				});
				if (transactionResult.ok) {
					return applyXattrPostcondition({
						container,
						actualOutputPath: transactionResult.value.outputPath,
						wasForcedCopy,
						removeXattrs: settings.removeXattrs,
						evidence: {
							engine: transactionResult.value.writtenBy,
							outputMode,
							// "passed" only when the check was required: the transaction returned ok,
							// so a required check ran and accepted the output. The optional
							// when-allowlisted check is not claimed.
							leakCheck: leakCheckDemand === "required" ? "passed" : "not-run",
						},
					});
				}
				return transactionFailureResult(transactionResult.error);
			}

			const result = await container.stripMetadata.execute({
				filePath,
				outputMode,
				preserveOrientation: settings.preserveOrientation,
				preserveColorProfile: settings.preserveColorProfile,
				preserveResolution: settings.preserveResolution,
				preserveTimestamps: settings.preserveTimestamps,
				saveAsCopy,
				outputPath,
			});
			if (result.ok) {
				return applyXattrPostcondition({
					container,
					actualOutputPath: outputPath ?? filePath,
					wasForcedCopy,
					removeXattrs: settings.removeXattrs,
				});
			}
			return { success: false, error: formatExifError(result.error) };
		}),
	);
}

async function applyXattrPostcondition({
	container,
	actualOutputPath,
	wasForcedCopy,
	removeXattrs,
	wroteFile = true,
	evidence,
}: {
	container: Container;
	actualOutputPath: string;
	wasForcedCopy: boolean;
	removeXattrs: boolean;
	wroteFile?: boolean;
	evidence?: RemoveMetadataEvidence;
}) {
	if (!removeXattrs) {
		const outputSize = (await stat(actualOutputPath)).size;
		return {
			success: true as const,
			outputPath: actualOutputPath,
			wasForcedCopy,
			wroteFile,
			outputSize,
			...(evidence === undefined ? {} : { evidence }),
		};
	}

	if (devXattrFailurePath === actualOutputPath) {
		devXattrFailurePath = undefined;
		return xattrFailureResult({
			actualOutputPath,
			error: new Error("deterministic development failure"),
		});
	}

	try {
		await container.removeXattrCommand.execute({ filePath: actualOutputPath });
	} catch (error) {
		return xattrFailureResult({ actualOutputPath, error });
	}

	const outputSize = (await stat(actualOutputPath)).size;
	return {
		success: true as const,
		outputPath: actualOutputPath,
		wasForcedCopy,
		wroteFile,
		outputSize,
		...(evidence === undefined ? {} : { evidence }),
	};
}

function setupDevXattrFailureBridge(): void {
	const eventEmitter = app as unknown as DevXattrFailureEventEmitter;
	devXattrFailurePath = undefined;
	if (devXattrFailureListener !== undefined) {
		eventEmitter.removeListener(
			DEV_XATTR_FAILURE_EVENT,
			devXattrFailureListener,
		);
		devXattrFailureListener = undefined;
	}

	if (app.isPackaged !== false || process.env.NODE_ENV !== "development") {
		return;
	}

	devXattrFailureListener = (filePath: unknown): void => {
		if (typeof filePath === "string") {
			devXattrFailurePath = filePath;
		}
	};
	eventEmitter.on(DEV_XATTR_FAILURE_EVENT, devXattrFailureListener);
}

function xattrFailureResult({
	actualOutputPath,
	error,
}: {
	actualOutputPath: string;
	error: unknown;
}) {
	const reason = error instanceof Error ? error.message : String(error);
	return {
		success: false as const,
		failureKind: "xattr" as const,
		detail: `Embedded metadata was removed, but macOS extended attributes could not be cleared: ${reason}`,
		residualPath: actualOutputPath,
	};
}

function generateMediaStagePath({ filePath }: { filePath: string }): string {
	const parsedPath = parse(filePath);
	// The staged name must not embed the source filename: a long source name
	// (valid up to NAME_MAX) would push the staged basename past the
	// filesystem limit and the verified write would fail before it starts.
	// A fixed prefix + UUID + the source extension keeps the basename short
	// and independent of the source name length.
	return join(
		dirname(filePath),
		`.exifcleaner-stage-${randomUUID()}${parsedPath.ext}`,
	);
}

function transactionFailureResult(error: OutputTransactionFailure): {
	success: false;
	failureKind: "write" | "verification" | "cleanup" | "commit";
	detail: string;
	residualPath?: string;
} {
	switch (error.code) {
		case "write-failed":
			return {
				success: false,
				failureKind: "write",
				detail:
					error.timedOut === true
						? "Generated output write failed: exceeded the write time limit"
						: "Generated output write failed",
				...(error.residualPath === undefined
					? {}
					: { residualPath: error.residualPath }),
			};
		case "verification-failed":
			return {
				success: false,
				failureKind: "verification",
				detail:
					error.diagnostic === undefined
						? "Generated output verification failed"
						: `Generated output verification failed (${error.verificationCode}): ${error.diagnostic}`,
			};
		case "cleanup-failed":
			return {
				success: false,
				failureKind: "cleanup",
				detail: "Generated output cleanup failed",
				residualPath: error.residualPath,
			};
		case "commit-failed":
			return {
				success: false,
				failureKind: "commit",
				detail: "Generated output commit failed",
			};
	}
}
