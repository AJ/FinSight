'use client';

import { useRef, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FileProcessor, type FileProcessorHandle } from '@/components/upload/FileProcessor';
import { AIConnectionBar } from '@/components/upload/AIConnectionBar';
import { Button } from '@/components/ui/button';
import { XIcon } from 'lucide-react';

interface UploadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function UploadDialog({ open, onOpenChange }: UploadDialogProps) {
  const [operation, setOperation] = useState<number | null>(null);
  const [cancelTarget, setCancelTarget] = useState<number | null>(null);
  const processor = useRef<FileProcessorHandle>(null);

  const handleRequestClose = () => {
    if (operation !== null) {
      setCancelTarget(operation);
      return;
    }
    setCancelTarget(null);
    onOpenChange(false);
  };

  const handleConfirmCancel = () => {
    if (cancelTarget === null || !processor.current?.cancel(cancelTarget)) return;
    setOperation(null);
    setCancelTarget(null);
    onOpenChange(false);
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            onOpenChange(true);
            return;
          }
          handleRequestClose();
        }}
      >
        <DialogContent
          className="sm:max-w-lg max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)]"
          showCloseButton={false}
          onPointerDownOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Upload Statement</DialogTitle>
          </DialogHeader>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="absolute top-4 right-4 h-8 w-8"
            onClick={handleRequestClose}
            aria-label="Close upload dialog"
          >
            <XIcon className="h-4 w-4" />
          </Button>
          <div className="min-w-0 space-y-4 overflow-y-auto overscroll-contain px-1 py-1">
            <AIConnectionBar disabled={operation !== null}>
              <FileProcessor
                cancelRef={processor}
                isProcessing={operation !== null}
                onClose={() => { setCancelTarget(null); onOpenChange(false); }}
                onProcessingChange={setOperation}
              />
            </AIConnectionBar>
            <DialogDescription className="text-xs text-muted-foreground text-center">
              Supports PDF, CSV, XLS, XLSX • AI processing uses your configured server
            </DialogDescription>
          </div>
        </DialogContent>
      </Dialog>

      {/* A hash check or extraction can finish while the user is deciding. */}
      <Dialog open={open && operation !== null && cancelTarget === operation}
        onOpenChange={visible => { if (!visible) setCancelTarget(null); }}>
        <DialogContent className="sm:max-w-md" onPointerDownOutside={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>Cancel Processing?</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <DialogDescription className="text-sm text-muted-foreground">
              Statement processing is still in progress. If you cancel now, the current run will be aborted and any in-progress results will be discarded.
            </DialogDescription>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setCancelTarget(null)}>
                Continue Processing
              </Button>
              <Button variant="destructive" onClick={handleConfirmCancel}>
                Yes, Cancel
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
