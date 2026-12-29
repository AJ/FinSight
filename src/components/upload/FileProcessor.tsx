"use client";

import { useState, useEffect, useCallback, useRef, useImperativeHandle, type Ref } from "react";
import { FileUpload } from "./FileUpload";
import { PasswordDialog } from "./PasswordDialog";
import { isPasswordError, PASSWORD_REASON } from "@/lib/parsers/documentExtraction";
import { isManualTypeSelectionError } from "@/lib/parsers/typeDetection";
import { runPreReviewPipeline } from "@/lib/pipelines/preReviewPipeline";
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';
import type { ReviewSessionPayload } from '@/lib/pipelines/types';
import { getExtractionFailures, extractionRecoveryInstruction } from '@/lib/review/extractionFailures';
import { AbortManager } from '@/lib/utils/AbortManager';
import { canNavigateTo } from '@/lib/utils/appNavigation';
import { useSettingsStore } from "@/lib/store/settingsStore";
import { usePathname, useRouter } from "next/navigation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { XCircle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { debugLog, debugWarn } from "@/lib/utils/debug";
import { computeFileHash } from "@/lib/utils/fileHash";
import { useTransactionStore } from "@/lib/store/transactionStore";
import { formatElapsedSeconds, getFileExtension } from "./fileUploadValidation";
import { formatProcessingSuccess, handlePasswordRetryResult, isAutoDetectAvailable, resolveDuplicateStatementType } from "./fileProcessorCompanions";

interface FileProcessorProps {
  onClose: () => void;
  isProcessing: boolean;
  onProcessingChange: (operation: number | null) => void;
  cancelRef?: Ref<FileProcessorHandle>;
}

export interface FileProcessorHandle { cancel: (runId: number) => boolean }

type StatementSelection = 'auto' | 'bank' | 'credit_card';

interface PendingImportRequest {
  readonly file: File;
  readonly sourceFileHash: string;
  readonly statementType?: StatementSelection;
  readonly password?: string;
  readonly isDuplicateImport: boolean;
}

export function FileProcessor({ onClose, isProcessing, onProcessingChange, cancelRef }: FileProcessorProps) {
  const activeOperation = useRef<{ phase: 'file-check' | 'extraction'; startedAt: number } | null>(null);
  const abortManager = useRef<AbortManager>(new AbortManager());
  const isMountedRef = useRef(true);
  const wasCancelledRef = useRef(false);
  const activeRun = useRef(0);
  const cancelProcessing = useCallback((reportCancellation = false) => {
    const operation = activeOperation.current;
    activeOperation.current = null;
    if (reportCancellation && operation) {
      debugLog({ file: 'components/upload/FileProcessor.tsx', method: 'cancelProcessing' }, 'File processing cancelled', {
        phase: operation.phase, elapsedMilliseconds: Date.now() - operation.startedAt,
      });
    }
    activeRun.current++;
    wasCancelledRef.current = true;
    abortManager.current.abortAll('Import cancelled');
  }, []);
  useImperativeHandle(cancelRef, () => ({
    cancel(runId) {
      if (!activeOperation.current || activeRun.current !== runId) return false;
      cancelProcessing(true);
      return true;
    },
  }), [cancelProcessing]);

  useEffect(() => {
    // Strict Mode replays setup after cleanup without recreating these refs.
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cancelProcessing();
    };
  }, [cancelProcessing]);

  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  // Password dialog state
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordAttempts, setPasswordAttempts] = useState(0);
  const [pendingRequest, setPendingRequest] = useState<PendingImportRequest | null>(null);
  const [draftReplacementDialogOpen, setDraftReplacementDialogOpen] = useState(false);

  // Statement type selector state
  // For PDFs: 'auto' | 'bank' | 'credit_card', defaulting to 'auto'
  // For CSV/XLSX: 'bank' | 'credit_card', defaulting to undefined (no selection)
  const [statementTypeDialogOpen, setStatementTypeDialogOpen] = useState(false);
  const statementType = pendingRequest?.statementType;
  // True when auto-detection already failed for the pending file — the dialog
  // re-opens with auto-detect withdrawn so the user must pick a type explicitly.
  const [typeDetectionFailed, setTypeDetectionFailed] = useState(false);

  // Duplicate file detection state
  const [duplicateDialogOpen, setDuplicateDialogOpen] = useState(false);

  const hasFileImported = useTransactionStore((state) => state.hasFileImported);
  const router = useRouter();
  const pathname = usePathname();

  const openReview = useCallback(() => {
    onClose();
    if (canNavigateTo('/review')) {
      router.push('/review');
    } else {
      toast.info('Your statement is ready for review.', {
        duration: Infinity,
        action: {
          label: 'Open Review',
          onClick: event => {
            if (canNavigateTo('/review')) router.push('/review');
            else event.preventDefault();
          },
        },
      });
    }
  }, [onClose, router]);

  // Common processing logic for staged review sessions
  const processReviewSession = useCallback((reviewSession: ReviewSessionPayload, startedAt: number) => {
    const transactionCount = reviewSession.transactions.length;
    const detectedCurrencyCode = reviewSession.currency.code;
    const failedChunks = reviewSession.sourceMetadata?.failedChunks;
    const failures = getExtractionFailures(reviewSession);
    const incomplete = failures.length > 0;
    if (wasCancelledRef.current) {
      return;
    }

    // Successful parse — clear any prior auto-detection failure flag.
    setTypeDetectionFailed(false);

    if (transactionCount === 0 && !incomplete) {
      reviewSessionRepository.clear();
      throw new Error(
        "No transactions found. Check that the statement contains transactions and that you selected the correct statement type.",
      );
    }

    const summary = formatProcessingSuccess(transactionCount, detectedCurrencyCode);
    if (incomplete) {
      toast.warning(failedChunks?.length ? `${failedChunks.length} sections could not be parsed`
        : `${failures.length} extraction ${failures.length === 1 ? 'issue requires' : 'issues require'} attention`, {
        description: `Recovered ${summary}. Source data could not be read reliably. You can inspect the recovered rows, but this import cannot be saved. ${extractionRecoveryInstruction(reviewSession.format)}`,
        duration: 10000,
      });
      debugWarn({ file: 'components/upload/FileProcessor.tsx', method: 'FileProcessor', sensitive: true },
        'parser',
        'Unresolved extraction issues:',
        failures
      );
    }

    const finishedAt = Date.now();
    if (!incomplete) {
      toast.success('Statement processed successfully', {
        description: `${summary} processed in ${formatElapsedSeconds(startedAt, finishedAt)} seconds`,
        duration: 5000,
      });
    }
    debugLog({ file: 'components/upload/FileProcessor.tsx', method: 'processReviewSession' },
      incomplete ? 'Partial extraction; opening Review' : 'Extraction finished; opening Review',
      { elapsedMilliseconds: finishedAt - startedAt, transactionCount, extractionFailureCount: failures.length });

    openReview();
  }, [openReview]);

  // The request owns all retry options. Dialogs only change the field the user
  // supplies; they must not reconstruct an upload and lose Import Anyway.
  const clearPendingImport = useCallback(() => {
    setPendingRequest(null);
    setDraftReplacementDialogOpen(false);
    setPasswordDialogOpen(false);
    setStatementTypeDialogOpen(false);
    setDuplicateDialogOpen(false);
    setPasswordAttempts(0);
    setPasswordError(null);
    setTypeDetectionFailed(false);
  }, []);

  const processPendingRequest = useCallback(async (request: PendingImportRequest, replaceDraft = false) => {
    if (!request.statementType) return;
    try {
      if (replaceDraft) {
        // Confirmation discards the previous review before any extraction begins,
        // including when the new import later fails, is cancelled, or yields no rows.
        reviewSessionRepository.clear();
        if (pathname === '/review') router.replace('/');
      } else {
        const existingReview = reviewSessionRepository.load();
        if (existingReview) {
          setPendingRequest(request);
          setStatementTypeDialogOpen(false);
          setDuplicateDialogOpen(false);
          setPasswordDialogOpen(false);
          setDraftReplacementDialogOpen(true);
          return;
        }
      }
    } catch {
      clearPendingImport();
      setError(replaceDraft
        ? 'Could not discard the unfinished review. The new import did not start.'
        : 'Could not check for an unfinished review. The new import did not start.');
      return;
    }
    const runId = ++activeRun.current;
    const startedAt = Date.now();
    activeOperation.current = { phase: 'extraction', startedAt };
    abortManager.current.abortAll('Import replaced');
    setPendingRequest(request);
    setPasswordDialogOpen(false);
    setStatementTypeDialogOpen(false);
    setDuplicateDialogOpen(false);
    onProcessingChange(runId);
    setError(null);
    setPasswordError(null);
    setProgress(request.password ? "Parsing PDF with password..." : null);

    const manager = new AbortManager();
    abortManager.current = manager;
    const signal = manager.signal();
    wasCancelledRef.current = false;
    const isCurrent = () => isMountedRef.current && activeRun.current === runId
      && !signal.aborted && !wasCancelledRef.current;
    try {
      const settings = useSettingsStore.getState();
      const reviewSession = await runPreReviewPipeline({
        file: request.file,
        provider: settings.llmProvider,
        baseUrl: settings.llmServerUrl,
        model: settings.llmModel || undefined,
        defaultCurrency: settings.currency,
        password: request.password,
        statementType: request.statementType === 'auto' ? undefined : request.statementType,
        onProgress: status => { if (isCurrent()) setProgress(status); },
        signal,
        isCurrent,
        sourceFileHash: request.sourceFileHash,
        isDuplicateImport: request.isDuplicateImport,
      });
      if (!isCurrent()) return;
      processReviewSession(reviewSession, startedAt);
      clearPendingImport();
    } catch (err) {
      if (!isCurrent()) return;
      const origin = { file: 'components/upload/FileProcessor.tsx', method: 'processPendingRequest' };
      const elapsedMilliseconds = Date.now() - startedAt;
      if (request.file.name.toLowerCase().endsWith('.pdf') && isPasswordError(err)) {
        if (request.password !== undefined && err.code === PASSWORD_REASON.INCORRECT_PASSWORD) {
          const retry = handlePasswordRetryResult(passwordAttempts);
          if (retry.maxReached) {
            debugWarn(origin, 'PDF password attempts exhausted', { elapsedMilliseconds });
            clearPendingImport();
            setError("Too many failed password attempts. Please try uploading again.");
            return;
          }
          debugWarn(origin, 'PDF password rejected; retry available', { elapsedMilliseconds, remainingAttempts: retry.remaining });
          setPasswordAttempts(passwordAttempts + 1);
          setPasswordError(`Incorrect password. ${retry.remaining} attempt${retry.remaining > 1 ? "s" : ""} remaining.`);
        } else {
          debugLog(origin, 'PDF password required', { elapsedMilliseconds });
        }
        setPasswordDialogOpen(true);
      } else if (isManualTypeSelectionError(err)) {
        debugLog(origin, 'Statement type selection required', { elapsedMilliseconds });
        setPendingRequest({ ...request, statementType: undefined });
        setPasswordAttempts(0);
        setTypeDetectionFailed(true);
        setStatementTypeDialogOpen(true);
      } else {
        debugWarn(origin, 'File extraction failed', { elapsedMilliseconds });
        clearPendingImport();
        setError(err instanceof Error ? err.message : "Failed to process file");
      }
    } finally {
      manager.abortAll();
      if (isMountedRef.current && activeRun.current === runId) {
        activeOperation.current = null;
        onProcessingChange(null);
        setProgress(null);
      }
    }
  }, [passwordAttempts, processReviewSession, onProcessingChange, clearPendingImport, pathname, router]);

  const handlePasswordSubmit = useCallback(async (password: string) => {
    if (pendingRequest) await processPendingRequest({ ...pendingRequest, password });
  }, [pendingRequest, processPendingRequest]);

  const handlePendingCancel = useCallback(() => {
    cancelProcessing(true);
    clearPendingImport();
    onProcessingChange(null);
    setProgress(null);
  }, [clearPendingImport, cancelProcessing, onProcessingChange]);

  const handleStatementTypeContinue = useCallback(async () => {
    if (pendingRequest) await processPendingRequest(pendingRequest);
  }, [pendingRequest, processPendingRequest]);

  const handleDuplicateContinue = useCallback(async () => {
    if (pendingRequest) await processPendingRequest({ ...pendingRequest, isDuplicateImport: true });
  }, [pendingRequest, processPendingRequest]);

  const handleFileSelect = async (file: File) => {
    const runId = ++activeRun.current;
    const startedAt = Date.now();
    activeOperation.current = { phase: 'file-check', startedAt };
    abortManager.current.abortAll('File selection replaced');
    clearPendingImport();
    wasCancelledRef.current = false;
    onProcessingChange(runId);
    setError(null);
    setProgress(null);
    try {
      const hash = await computeFileHash(file);
      if (!isMountedRef.current || wasCancelledRef.current || activeRun.current !== runId) return;
      const check = hasFileImported(hash);
      const request: PendingImportRequest = {
        file,
        sourceFileHash: hash,
        statementType: check.alreadyImported
          ? (check.sourceType ? resolveDuplicateStatementType(check.sourceType) : 'bank')
          : (getFileExtension(file.name) === '.pdf' ? 'auto' : undefined),
        isDuplicateImport: false,
      };
      setPendingRequest(request);
      if (check.alreadyImported) setDuplicateDialogOpen(true);
      else setStatementTypeDialogOpen(true);
      debugLog({ file: 'components/upload/FileProcessor.tsx', method: 'handleFileSelect' }, 'File checked for previous imports', {
        alreadyImported: check.alreadyImported, elapsedMilliseconds: Date.now() - startedAt,
      });
    } catch (err) {
      if (!isMountedRef.current || wasCancelledRef.current || activeRun.current !== runId) return;
      debugWarn({ file: 'components/upload/FileProcessor.tsx', method: 'handleFileSelect' }, 'File check failed', {
        elapsedMilliseconds: Date.now() - startedAt,
      });
      clearPendingImport();
      setError(err instanceof Error ? err.message : "Failed to process file");
    } finally {
      if (isMountedRef.current && activeRun.current === runId) {
        activeOperation.current = null;
        onProcessingChange(null);
        setProgress(null);
      }
    }
  };

  return (
    <div className="space-y-4">
      {isProcessing ? (
        <Card className="bg-muted/50 border-primary/20">
          <CardContent className="flex flex-col items-center justify-center py-12 gap-4">
            <Loader2 className="h-12 w-12 animate-spin text-primary" />
            <div className="text-center">
              <p className="text-lg font-semibold">
                {progress || 'Processing your statement...'}
              </p>
              {!progress && (
                <p className="text-sm text-muted-foreground">
                  This may take a few moments depending on file size
                </p>
              )}
            </div>
          </CardContent>
        </Card>
      ) : (
        <FileUpload onFileSelect={handleFileSelect} />
      )}

      {/* Password Dialog */}
      <PasswordDialog
        open={passwordDialogOpen}
        onOpenChange={(open) => {
          debugLog({ file: 'components/upload/FileProcessor.tsx', method: 'FileProcessor' }, '[FileProcessor][PasswordDialog] onOpenChange called with open:', open);
          if (!open) {
            handlePendingCancel();
          }
        }}
        onSubmit={handlePasswordSubmit}
        error={passwordError || undefined}
        reason={passwordAttempts > 0 ? 2 : 1}
      />

      {error && (
        <Alert variant="destructive">
          <XCircle className="h-4 w-4" />
          <AlertDescription>
            <div className="space-y-2">
              <p className="font-semibold">Error: {error}</p>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* Statement Type Selector Dialog */}
      <Dialog
        open={statementTypeDialogOpen}
        onOpenChange={(open) => {
          // Prevent closing while processing
          if (!open && isProcessing) return;
          if (!open) handlePendingCancel();
        }}
      >
        <DialogContent
          onEscapeKeyDown={(e) => {
            // Prevent escape key while processing
            if (isProcessing) {
              e.preventDefault();
              return;
            }
            handlePendingCancel();
          }}
        >
          <DialogHeader>
            <DialogTitle>Statement Type</DialogTitle>
            <DialogDescription>
              {typeDetectionFailed
                ? "Couldn't determine the statement type automatically — please select it."
                : "How should we detect the statement type?"}
            </DialogDescription>
          </DialogHeader>
          <RadioGroup
            value={statementType ?? ''}
            onValueChange={(value) => {
              if (value === 'auto' || value === 'bank' || value === 'credit_card') {
                setPendingRequest(request => request ? { ...request, statementType: value } : null);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && statementType) {
                e.preventDefault();
                handleStatementTypeContinue();
              }
            }}
          >
            {/* Auto-detect is only available for PDFs */}
            {isAutoDetectAvailable(pendingRequest?.file.name ?? null) && !typeDetectionFailed && (
              <div className="flex items-start space-x-2">
                <RadioGroupItem value="auto" id="auto-detect" />
                <Label htmlFor="auto-detect" className="flex-1">
                  <div className="font-medium">Auto-detect</div>
                  <div className="text-sm text-muted-foreground">
                    Uses AI to identify statement type (takes 5-10 seconds)
                  </div>
                </Label>
              </div>
            )}
            <div className="flex items-start space-x-2">
              <RadioGroupItem value="bank" id="bank-statement" />
              <Label htmlFor="bank-statement" className="flex-1">
                <div className="font-medium">Bank Statement</div>
                <div className="text-sm text-muted-foreground">
                  Savings or Current account statement
                </div>
              </Label>
            </div>
            <div className="flex items-start space-x-2">
              <RadioGroupItem value="credit_card" id="cc-statement" />
              <Label htmlFor="cc-statement" className="flex-1">
                <div className="font-medium">Credit Card Statement</div>
                <div className="text-sm text-muted-foreground">
                  Credit card billing statement
                </div>
              </Label>
            </div>
          </RadioGroup>
          <DialogFooter>
            <Button variant="outline" onClick={handlePendingCancel}>
              Cancel
            </Button>
            <Button onClick={handleStatementTypeContinue} disabled={!statementType}>
              Continue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Duplicate File Warning Dialog */}
      <Dialog open={duplicateDialogOpen} onOpenChange={(open) => { if (!open) handlePendingCancel(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Duplicate Statement Detected</DialogTitle>
            <DialogDescription>
              This statement was already imported. Importing it again will create
              duplicate transactions.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={handlePendingCancel}>
              Cancel
            </Button>
            <Button onClick={handleDuplicateContinue}>
              Import Anyway
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={draftReplacementDialogOpen} onOpenChange={(open) => { if (!open) handlePendingCancel(); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Replace unfinished review?</DialogTitle>
            <DialogDescription>
              You have an unfinished review. Importing this statement will replace it and discard your unsaved changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => {
              handlePendingCancel();
              if (pathname === '/review') onClose();
              else openReview();
            }}>Continue reviewing</Button>
            <Button onClick={() => {
              if (!pendingRequest) return;
              setDraftReplacementDialogOpen(false);
              void processPendingRequest(pendingRequest, true);
            }}>Import anyway</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
