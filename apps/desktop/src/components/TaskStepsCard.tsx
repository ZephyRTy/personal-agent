import { useEffect, useState } from "react";
import type { TaskPlanStep } from "@personal-agent/shared";
import { CheckCircle2, ChevronRight, Circle, Loader2, MinusCircle, XCircle } from "lucide-react";
import { formatElapsedDuration } from "../lib/format-progress.ts";

interface TaskStepsCardProps {
  steps: TaskPlanStep[];
  startedAt?: string | null;
  endedAt?: string | null;
  isRunning: boolean;
}

export function TaskStepsCard({ steps, startedAt, endedAt, isRunning }: TaskStepsCardProps) {
  const [expanded, setExpanded] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  if (steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const totalCount = steps.length;
  const ratio = totalCount > 0 ? doneCount / totalCount : 0;
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - ratio);
  const elapsed = formatElapsedDuration(startedAt, endedAt, nowMs);

  return (
    <div className="steps-tracker">
      <button
        type="button"
        className="steps-tracker-trigger"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="steps-tracker-elapsed">
          {elapsed ? (isRunning ? `已运行 ${elapsed}` : `耗时 ${elapsed}`) : "任务进度"}
        </span>
        <ChevronRight
          size={13}
          className={`steps-tracker-chevron ${expanded ? "is-open" : ""}`}
          aria-hidden="true"
        />
        <span className="steps-tracker-count">
          <svg className="steps-ring" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <circle
              cx="8"
              cy="8"
              r={radius}
              fill="none"
              stroke="var(--border-strong)"
              strokeWidth="1.8"
            />
            <circle
              cx="8"
              cy="8"
              r={radius}
              fill="none"
              stroke="var(--ink-primary)"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 8 8)"
            />
          </svg>
          <span>
            {doneCount}/{totalCount} steps
          </span>
        </span>
      </button>

      {expanded && (
        <div className="steps-tracker-card">
          <ul className="steps-tracker-list" role="list">
            {steps.map((step, idx) => (
              <li key={`${idx}_${step.title}`} className={`steps-tracker-item is-${step.status}`}>
                <span className="steps-tracker-icon" aria-hidden="true">
                  {step.status === "done" ? (
                    <CheckCircle2 size={14} />
                  ) : step.status === "in_progress" ? (
                    <Loader2 size={14} className="steps-spin" />
                  ) : step.status === "failed" ? (
                    <XCircle size={14} />
                  ) : step.status === "skipped" ? (
                    <MinusCircle size={14} />
                  ) : (
                    <Circle size={14} />
                  )}
                </span>
                <span className="steps-tracker-title">{step.title}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
