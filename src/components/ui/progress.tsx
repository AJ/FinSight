"use client"

import * as React from "react"
import * as ProgressPrimitive from "@radix-ui/react-progress"

import { cn } from "@/lib/utils"

function Progress({
  className,
  value,
  max = 100,
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.Root>) {
  // Radix treats out-of-range values as indeterminate. Keep the bar bounded
  // and allow callers to announce the actual figure through aria-valuetext.
  const limit = Number.isFinite(max) && max > 0 ? max : 100
  const bounded = value != null && Number.isFinite(value) ? Math.max(0, Math.min(value, limit)) : null
  const percent = bounded === null ? 0 : bounded / limit * 100
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      max={limit}
      value={bounded}
      className={cn(
        "bg-primary/20 relative h-2 w-full overflow-hidden rounded-full",
        className
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className="bg-primary h-full w-full flex-1 transition-all"
        style={{ transform: `translateX(${percent - 100}%)` }}
      />
    </ProgressPrimitive.Root>
  )
}

export { Progress }
