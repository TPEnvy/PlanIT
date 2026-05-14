// src/pages/TaskDetail.jsx
import React, { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import { firestore } from "../server.js/firebase";
import { useAuth } from "../contexts/AuthContext";
import Navbar from "../components/Navbar";
import { computePriorityScore } from "../utils/Patternengine";
import {
  buildPreventNewTasksMessage,
  buildSuggestSplitMessage,
  normalizePatternTitle,
  recomputeAndSavePatternStats,
  shouldPreventNewTasks,
  shouldSuggestSplit,
} from "../utils/pattern";
import PageTransition from "../components/PageTransition";
import {
  createUserNotification,
  showDeviceNotification,
} from "../utils/notifications";
import { inferAutoTrackedActualMinutes } from "../utils/taskHelpers";

// Safely converts timestamps, ISO strings, and dates into a Date object.
function safeDate(value) {
  if (!value) return null;
  try {
    if (typeof value?.toDate === "function") return value.toDate();
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

// Formats a timestamp for display in the task detail screen.
function formatDateTime(value) {
  if (!value) return "N/A";
  return value.toLocaleString();
}

// Formats a minute count into a compact duration label.
function formatDuration(minutes) {
  if (minutes == null || Number.isNaN(Number(minutes))) return "N/A";
  const numericMinutes = Number(minutes);
  if (numericMinutes <= 0) return "0 min";
  if (numericMinutes < 60) {
    const totalSeconds = Math.round(numericMinutes * 60);
    const wholeMinutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;

    if (seconds === 0) return `${wholeMinutes} min`;
    if (wholeMinutes === 0) return `${seconds} sec`;
    return `${wholeMinutes} min ${seconds} sec`;
  }
  const hours = numericMinutes / 60;
  if (hours < 24) {
    return `${hours.toFixed(hours % 1 === 0 ? 0 : 1)} h`;
  }
  const days = numericMinutes / 1440;
  return `${days.toFixed(days % 1 === 0 ? 0 : 1)} day(s)`;
}

// Formats a numeric value as a percentage label.
function formatPercent(value) {
  if (value == null || Number.isNaN(Number(value))) return "N/A";
  return `${(Number(value) * 100).toFixed(0)}%`;
}

// Formats model and priority scores for the UI.
function formatScore(value, digits = 4) {
  if (value == null || Number.isNaN(Number(value))) return "N/A";
  return Number(value).toFixed(digits);
}

// Renders one label-value pair in compact detail panels.
function LabelValue({ label, value }) {
  return (
    <p>
      <strong>{label}:</strong> {value}
    </p>
  );
}

// Explains whether actual time was under, equal to, or over the estimate.
function describeOverrunRatio(value) {
  if (value == null || Number.isNaN(Number(value))) return "N/A";

  const ratio = Number(value);
  if (ratio === 1) return "On time";
  if (ratio < 1) return "Underrun";
  return "Overrun";
}

// Checks whether a task is already completed or missed.
function isResolvedTask(task) {
  return (
    task?.status === "completed" ||
    task?.status === "missed" ||
    task?.finalized === true ||
    Number(task?.completedCount || 0) > 0 ||
    Number(task?.missedCount || 0) > 0
  );
}

// Maps a risk level to simple colors that are easier to scan than raw scores.
function getRiskToneClasses(tone) {
  if (tone === "red") return "border-red-200 bg-red-50 text-red-700";
  if (tone === "amber") return "border-amber-200 bg-amber-50 text-amber-700";
  if (tone === "emerald")
    return "border-emerald-200 bg-emerald-50 text-emerald-700";
  return "border-gray-200 bg-gray-50 text-gray-700";
}

// Converts the combined ML score and guardrails into a plain-language level.
function getFriendlyRiskLevel(score, { patternSuggestsSplit, patternBlocksNewTasks }) {
  if (patternBlocksNewTasks) {
    return {
      label: "High attention",
      tone: "red",
      description:
        "This task pattern has enough warning signs that the system may slow down new similar tasks.",
    };
  }

  if (patternSuggestsSplit) {
    return {
      label: "High attention",
      tone: "red",
      description:
        "Similar tasks were missed often enough that smaller steps may work better.",
    };
  }

  if (score == null || Number.isNaN(Number(score))) {
    return {
      label: "Learning",
      tone: "gray",
      description:
        "The system needs more task history before it can give a confident warning.",
    };
  }

  const numericScore = Number(score);
  if (numericScore >= 0.7) {
    return {
      label: "High attention",
      tone: "red",
      description:
        "This task is more likely to be missed based on recent and past behavior.",
    };
  }

  if (numericScore >= 0.4) {
    return {
      label: "Needs a little attention",
      tone: "amber",
      description:
        "This task has some warning signs, so keeping the schedule realistic matters.",
    };
  }

  return {
    label: "Low attention",
    tone: "emerald",
    description:
      "The task looks manageable based on the available pattern history.",
  };
}

// Explains how the adaptive boost affects priority without exposing formulas first.
function getPriorityGuidance(priority, rawAdaptiveBoost) {
  const appliedBoost = Number(priority?.adaptiveBoost || 0);
  const originalBoost =
    rawAdaptiveBoost == null || Number.isNaN(Number(rawAdaptiveBoost))
      ? appliedBoost
      : Number(rawAdaptiveBoost);

  if (!priority) {
    return {
      label: "Recorded priority",
      tone: "gray",
      description:
        "This task is finalized, so the score is kept for history instead of live sorting.",
    };
  }

  if (appliedBoost >= 1 || originalBoost >= 1) {
    return {
      label: "Move up",
      tone: "amber",
      description:
        "The system is raising this task because similar tasks need more attention.",
    };
  }

  if (appliedBoost <= -0.25 || originalBoost <= -0.25) {
    return {
      label: "Stable",
      tone: "emerald",
      description:
        "Recent behavior looks steady, so the task does not need extra priority pressure.",
    };
  }

  return {
    label: "Normal",
    tone: "emerald",
    description:
      "Priority is mostly based on difficulty, urgency, importance, and deadline.",
  };
}

// Builds short explanations for the visible task guidance card.
function buildTaskInsightReasons({
  patternStats,
  taskOverrunRatio,
  patternSuggestsSplit,
  patternBlocksNewTasks,
}) {
  const reasons = [];
  const missed = Number(
    patternStats?.historicalTotalMissed ??
      patternStats?.total_missed ??
      patternStats?.totalMissed ??
      0
  );
  const pending = Number(patternStats?.pendingTaskCount ?? 0);

  if (patternBlocksNewTasks) {
    reasons.push("There are too many active warning signs for this pattern.");
  }
  if (patternSuggestsSplit) {
    reasons.push("Breaking the task into smaller parts may make it easier to finish.");
  }
  if (missed >= 3) {
    reasons.push("Similar tasks were missed several times before.");
  }
  if (taskOverrunRatio != null && Number(taskOverrunRatio) > 1.2) {
    reasons.push("This task took longer than the original estimate.");
  }
  if (pending > 1) {
    reasons.push("There are multiple pending tasks with the same pattern.");
  }
  if (patternStats?.recoveryUnlocked === true) {
    reasons.push("Recent completions show this pattern is recovering.");
  }

  if (reasons.length === 0) {
    reasons.push("No strong warning signs are showing for this task yet.");
  }

  return reasons.slice(0, 4);
}

// Chooses one practical next step from the current pattern state.
function getSuggestedAction({ patternSuggestsSplit, patternBlocksNewTasks, riskTone }) {
  if (patternBlocksNewTasks) {
    return "Finish, reschedule, or split the risky pending task before adding more similar work.";
  }
  if (patternSuggestsSplit) {
    return "Split this into smaller task segments with clearer time estimates.";
  }
  if (riskTone === "red" || riskTone === "amber") {
    return "Keep the schedule lighter around this task and check the estimate before starting.";
  }
  return "Continue with the current schedule.";
}

// Documents the task detail helper.
export default function TaskDetail() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { taskId } = useParams();

  const [task, setTask] = useState(null);
  const [patternStats, setPatternStats] = useState(null);
  const [aggStats, setAggStats] = useState({
    completed: 0,
    missed: 0,
    docCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    let mounted = true;

    // Loads the selected task document for the current user.
    async function loadTask() {
      if (!user || !taskId) return;

      setLoading(true);

      const ref = doc(firestore, `users/${user.uid}/tasks/${taskId}`);
      const snap = await getDoc(ref);

      if (!snap.exists()) {
        if (mounted) {
          setTask(null);
          setLoading(false);
        }
        return;
      }

      const data = snap.data() || {};

      if (mounted) {
        setTask({
          id: snap.id,
          ...data,
          completedCount: Number(data.completedCount || 0),
          missedCount: Number(data.missedCount || 0),
          lastActualMinutes:
            data.lastActualMinutes == null
              ? null
              : Number(data.lastActualMinutes),
          totalActualMinutes: Number(data.totalActualMinutes || 0),
          estimatedMinutes:
            data.estimatedMinutes == null ? null : Number(data.estimatedMinutes),
          breakMinutes: data.breakMinutes == null ? null : Number(data.breakMinutes),
          originalEstimatedMinutes:
            data.originalEstimatedMinutes == null
              ? null
              : Number(data.originalEstimatedMinutes),
          dueDate: safeDate(data.dueDate),
          startAt: safeDate(data.startAt),
          endAt: safeDate(data.endAt),
          createdAt: safeDate(data.createdAt),
          updatedAt: safeDate(data.updatedAt),
          completedAt: safeDate(data.completedAt),
          lastCompletedAt: safeDate(data.lastCompletedAt),
          missedAt: safeDate(data.missedAt),
          lastMissedAt: safeDate(data.lastMissedAt),
          splitAt: safeDate(data.splitAt),
        });
      }

      setLoading(false);
    }

    loadTask();
    return () => {
      mounted = false;
    };
  }, [user, taskId]);

  useEffect(() => {
    let mounted = true;

    // Loads the pattern document that belongs to the selected task title.
    async function loadPattern() {
      if (!user || !task?.normalizedTitle) return;

      const normalized = task.normalizedTitle.trim().toLowerCase();
      let nextPatternStats = null;

      try {
        nextPatternStats = await recomputeAndSavePatternStats(user.uid, normalized, {
          propagate: true,
        });
      } catch (mlError) {
        console.warn("Pattern refresh from ML API failed:", mlError);
      }

      if (!nextPatternStats) {
        const patternRef = doc(
          firestore,
          `users/${user.uid}/patterns/${normalized}`
        );
        const patternSnap = await getDoc(patternRef);
        nextPatternStats = patternSnap.exists() ? patternSnap.data() : null;
      }

      if (mounted) {
        setPatternStats(nextPatternStats);
      }

      const tasksRef = collection(firestore, `users/${user.uid}/tasks`);
      const sameTitleQuery = query(
        tasksRef,
        where("normalizedTitle", "==", normalized)
      );
      const sameTitleSnap = await getDocs(sameTitleQuery);

      let completed = 0;
      let missed = 0;
      let docCount = 0;

      sameTitleSnap.forEach((taskDoc) => {
        const data = taskDoc.data() || {};
        docCount += 1;
        completed += Number(data.completedCount || 0);
        missed += Number(data.missedCount || 0);
      });

      if (mounted) {
        setAggStats({ completed, missed, docCount });
      }
    }

    loadPattern();
    return () => {
      mounted = false;
    };
  }, [user, task]);

  const priority = useMemo(() => {
    // Priority detail is shown only for active tasks; completed/missed tasks are historical.
    if (!task || isResolvedTask(task)) {
      return null;
    }

    return computePriorityScore(task, patternStats);
  }, [task, patternStats]);
  const patternDocCount = Number(
    patternStats?.docCount ??
      patternStats?.historicalDocCount ??
      task?.patternDocCount ??
      0
  );
  const patternConfidence =
    patternDocCount > 0 ? Math.min(patternDocCount / 5, 1) : null;
  const storedTaskPriority =
    typeof task?.priorityScore === "number" ? task.priorityScore : null;
  const rawAdaptiveBoost =
    patternStats?.adaptiveBoost ?? task?.adaptiveBoost ?? null;
  // These are stored separately so the thesis view can compare each model score.
  const logisticRegressionRisk =
    patternStats?.risk_lr ?? patternStats?.riskLr ?? null;
  const xgBoostRisk = patternStats?.risk_xgb ?? patternStats?.riskXgb ?? null;

  const isFinalized = isResolvedTask(task);

  const statusStyle =
    task?.status === "completed"
      ? "bg-emerald-100 text-emerald-700"
      : task?.status === "missed"
      ? "bg-red-100 text-red-700"
      : "bg-gray-100 text-gray-700";

  const patternSuggestsSplit =
    // Split warnings come from the shared pattern utility so cards and details agree.
    shouldSuggestSplit(patternStats) &&
    !task?.isSplitParent &&
    !task?.isSplitSegment;
  const patternBlocksNewTasks = shouldPreventNewTasks(patternStats);
  const createdAt = task?.createdAt || null;
  const updatedAt = task?.updatedAt || null;
  const lastCompletedAt = task?.lastCompletedAt || task?.completedAt || null;
  const lastMissedAt = task?.lastMissedAt || task?.missedAt || null;
  const normalizedTitle =
    task?.normalizedTitle || normalizePatternTitle(task?.title || "task");
  const inferredTaskActualMinutes = inferAutoTrackedActualMinutes(
    task,
    lastCompletedAt
  );
  const taskActualMinutes =
    inferredTaskActualMinutes != null
      ? inferredTaskActualMinutes
      : Number(task?.lastActualMinutes || 0) > 0
      ? Number(task.lastActualMinutes)
      : null;
  const displayedTrackedMinutes =
    inferredTaskActualMinutes != null
      ? inferredTaskActualMinutes
      : Number(task?.totalActualMinutes || 0);
  const displayedLastActualMinutes =
    inferredTaskActualMinutes != null
      ? inferredTaskActualMinutes
      : Number(task?.lastActualMinutes || 0);
  const taskOverrunRatio =
    task?.mode !== "floating" &&
    (task?.status === "completed" || Number(task?.completedCount || 0) > 0) &&
    Number(task?.estimatedMinutes || 0) > 0 &&
    Number(taskActualMinutes || 0) > 0
      ? Number(taskActualMinutes) / Math.max(1, Number(task.estimatedMinutes))
      : null;
  const combinedMlRisk = patternStats?.mlRiskScore ?? task?.mlRiskScore ?? null;
  const friendlyRisk = getFriendlyRiskLevel(combinedMlRisk, {
    patternSuggestsSplit,
    patternBlocksNewTasks,
  });
  const priorityGuidance = getPriorityGuidance(priority, rawAdaptiveBoost);
  const taskInsightReasons = buildTaskInsightReasons({
    patternStats,
    taskOverrunRatio,
    patternSuggestsSplit,
    patternBlocksNewTasks,
  });
  const suggestedAction = getSuggestedAction({
    patternSuggestsSplit,
    patternBlocksNewTasks,
    riskTone: friendlyRisk.tone,
  });
  const displayPriorityScore =
    priority?.final ?? storedTaskPriority ?? task?.priorityScore ?? null;

  // Marks the current task as completed and refreshes its pattern.
  const handleMarkCompleted = async () => {
    if (!user || !task || isFinalized) return;

    setActionError("");
    setActionLoading(true);
    const ref = doc(firestore, `users/${user.uid}/tasks/${task.id}`);
    const resolvedAt = new Date();
    const actualMinutes = inferAutoTrackedActualMinutes(task, resolvedAt);

    try {
      const updatePayload = {
        completedCount: increment(1),
        totalCompletions: increment(1),
        lastOutcome: "completed",
        status: "completed",
        finalized: true,
        lastCompletedAt: serverTimestamp(),
        completedAt: serverTimestamp(),
      };

      if (actualMinutes != null) {
        updatePayload.totalActualMinutes = increment(actualMinutes);
        updatePayload.lastActualMinutes = actualMinutes;
      }

      await updateDoc(ref, updatePayload);

      await createUserNotification(user.uid, {
        title: "Task completed",
        body: `${task.title || "Untitled task"} was marked as completed.`,
        taskId: task.id,
        type: "task_completed",
        notificationId: `task_completed_${task.id}`,
      });
      await showDeviceNotification(
        "Task completed",
        `${task.title || "Untitled task"} was marked as completed.`,
        {
          data: { taskId: task.id, type: "task_completed" },
          tag: `task_completed:${task.id}`,
        }
      );

      try {
        await recomputeAndSavePatternStats(user.uid, normalizedTitle, {
          propagate: true,
        });
      } catch (mlError) {
        console.warn("ML recompute failed:", mlError);
      }

      navigate("/tasks", { replace: true });
    } catch (err) {
      console.error("Complete error:", err);
      setActionError("Failed to mark this task as completed. Please try again.");
    } finally {
      setActionLoading(false);
    }
  };

  // Marks the current task as missed and refreshes its pattern.
  const handleMarkMissed = async () => {
    if (!user || !task || isFinalized) return;

    setActionError("");
    setActionLoading(true);
    const ref = doc(firestore, `users/${user.uid}/tasks/${task.id}`);

    try {
      await updateDoc(ref, {
        missedCount: increment(1),
        lastOutcome: "missed",
        status: "missed",
        finalized: true,
        missedAt: serverTimestamp(),
        lastMissedAt: serverTimestamp(),
      });

      await createUserNotification(user.uid, {
        title: "Task missed",
        body: `${task.title || "Untitled task"} was marked as missed.`,
        taskId: task.id,
        type: "task_missed",
        notificationId: `task_missed_${task.id}`,
      });
      await showDeviceNotification(
        "Task missed",
        `${task.title || "Untitled task"} was marked as missed.`,
        {
          data: { taskId: task.id, type: "task_missed" },
          tag: `task_missed:${task.id}`,
        }
      );

      let nextPatternData = null;
      try {
        nextPatternData = await recomputeAndSavePatternStats(
          user.uid,
          normalizedTitle,
          { propagate: true }
        );
      } catch (mlError) {
        console.warn("ML recompute failed:", mlError);
      }

      const shouldRecommendSplit =
        shouldSuggestSplit(nextPatternData) &&
        !task.isSplitParent &&
        !task.isSplitSegment;

      if (shouldPreventNewTasks(nextPatternData)) {
        window.alert(
          buildPreventNewTasksMessage(
            nextPatternData.normalizedTitle ||
              task.normalizedTitle ||
              task.title
          )
        );
      } else if (shouldRecommendSplit) {
        window.alert(
          buildSuggestSplitMessage(
            nextPatternData?.normalizedTitle ||
              task.normalizedTitle ||
              task.title
          )
        );
      }

      navigate("/tasks", { replace: true });
    } catch (err) {
      console.error("Missed error:", err);
      setActionError("Failed to mark this task as missed. Please try again.");
    } finally {
      setActionLoading(false);
    }
  };

  // Deletes the current task and its related notification records.
  const handleDelete = async () => {
    if (!user || !task) return;

    const ok = window.confirm(`Delete task "${task.title || "Untitled task"}"?`);
    if (!ok) return;

    const ref = doc(firestore, `users/${user.uid}/tasks/${task.id}`);
    await deleteDoc(ref);
    await recomputeAndSavePatternStats(
      user.uid,
      task.normalizedTitle || normalizePatternTitle(task.title),
      { propagate: true }
    );
    navigate("/tasks");
  };

  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-green-50 to-emerald-100">
        <div className="bg-white rounded-2xl shadow-xl p-6 border border-emerald-100 text-sm text-gray-700">
          You must be logged in to view tasks.
        </div>
      </div>
    );
  }

  return (
    <PageTransition>
      <div className="min-h-screen bg-gradient-to-br from-green-50 to-emerald-500">
        <Navbar />

        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6">
          <button
            type="button"
            onClick={() => navigate("/tasks")}
            className="mb-4 inline-flex items-center text-sm text-emerald-700 hover:underline"
          >
            Back to tasks
          </button>

          <div className="bg-white rounded-2xl shadow-xl border border-emerald-100 p-6 sm:p-8">
            {loading ? (
              <div className="text-sm text-gray-600">Loading task...</div>
            ) : !task ? (
              <div className="text-sm text-gray-600">Task not found.</div>
            ) : (
              <>
                <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between mb-6">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap mb-2">
                      <h1 className="text-2xl font-bold text-emerald-800">
                        {task.title || "Untitled task"}
                      </h1>
                      <span
                        className={`px-3 py-1 rounded-full text-xs font-semibold ${statusStyle}`}
                      >
                        {(task.status || "pending").toUpperCase()}
                      </span>
                      {task.isSplitSegment && (
                        <span className="px-3 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-700">
                          Segment {task.segmentIndex || "?"}/{task.segmentCount || "?"}
                        </span>
                      )}
                      {task.isSplitParent && (
                        <span className="px-3 py-1 rounded-full text-xs font-semibold bg-blue-100 text-blue-700">
                          Split parent
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-gray-600">
                      Review the schedule, progress, and guidance for this task.
                    </p>
                  </div>

                  <div className="text-right">
                    <p className="text-xs text-gray-500">Priority</p>
                    <p className="text-2xl font-semibold text-emerald-800">
                      {displayPriorityScore != null
                        ? formatScore(displayPriorityScore, 2)
                        : "Not ranked"}
                    </p>
                    <span
                      className={`mt-1 inline-flex rounded-full border px-3 py-1 text-xs font-semibold ${getRiskToneClasses(
                        priorityGuidance.tone
                      )}`}
                    >
                      {priorityGuidance.label}
                    </span>
                  </div>
                </div>

                {patternBlocksNewTasks && (
                  <div className="mb-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
                    {buildPreventNewTasksMessage(
                      patternStats?.normalizedTitle || task.normalizedTitle || task.title
                    )}
                  </div>
                )}

                {!patternBlocksNewTasks && patternSuggestsSplit && (
                  <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-700">
                    {buildSuggestSplitMessage(
                      patternStats?.normalizedTitle || task.normalizedTitle || task.title
                    )}
                  </div>
                )}

                {patternStats?.recoveryUnlocked === true && (
                  <div className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-700">
                    Recent completion performance is strong enough to lift the
                    focus lock for this task pattern.
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 mb-6 text-sm text-gray-700">
                  <div className="rounded-2xl border border-emerald-100 bg-emerald-50/70 p-4">
                    <p className="font-semibold text-emerald-800 mb-2">
                      Schedule
                    </p>
                    <div className="space-y-1 text-xs">
                      <LabelValue
                        label="Mode"
                        value={task.mode === "floating" ? "To-Do" : "Scheduled"}
                      />
                      <LabelValue
                        label="Start"
                        value={formatDateTime(task.startAt)}
                      />
                      <LabelValue label="End" value={formatDateTime(task.endAt)} />
                      <LabelValue
                        label="Estimated duration"
                        value={formatDuration(task.estimatedMinutes)}
                      />
                      <LabelValue
                        label="Recommended break"
                        value={formatDuration(task.breakMinutes)}
                      />
                    </div>
                  </div>

                  <div className="rounded-2xl border border-emerald-100 bg-emerald-50/70 p-4">
                    <p className="font-semibold text-emerald-800 mb-2">
                      Task settings
                    </p>
                    <div className="space-y-1 text-xs">
                      <LabelValue
                        label="Urgency"
                        value={task.urgencyLevel || "N/A"}
                      />
                      <LabelValue
                        label="Importance"
                        value={task.importanceLevel || "N/A"}
                      />
                      <LabelValue
                        label="Difficulty"
                        value={task.difficultyLevel || "N/A"}
                      />
                      <LabelValue
                        label="Normalized title"
                        value={task.normalizedTitle || "N/A"}
                      />
                    </div>
                  </div>

                  <div className="rounded-2xl border border-emerald-100 bg-emerald-50/70 p-4">
                    <p className="font-semibold text-emerald-800 mb-2">
                      Activity
                    </p>
                    <div className="space-y-1 text-xs">
                      <LabelValue
                        label="Created"
                        value={formatDateTime(createdAt)}
                      />
                      <LabelValue
                        label="Updated"
                        value={formatDateTime(updatedAt)}
                      />
                      <LabelValue
                        label="Completed count"
                        value={task.completedCount}
                      />
                      <LabelValue
                        label="Missed count"
                        value={task.missedCount}
                      />
                      <LabelValue
                        label="Last completed"
                        value={formatDateTime(lastCompletedAt)}
                      />
                      <LabelValue
                        label="Last missed"
                        value={formatDateTime(lastMissedAt)}
                      />
                      <LabelValue
                        label="Last actual minutes"
                        value={formatDuration(displayedLastActualMinutes)}
                      />
                      <LabelValue
                        label="Actual minutes tracked"
                        value={formatDuration(displayedTrackedMinutes)}
                      />
                    </div>
                  </div>
                </div>

                {(task.description ||
                  task.isSplitParent ||
                  task.isSplitSegment ||
                  task.parentTaskId ||
                  task.sourceWasSuggestion) && (
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6 text-sm text-gray-700">
                    {task.description && (
                      <div className="rounded-2xl border border-emerald-100 bg-white p-4">
                        <p className="font-semibold text-emerald-800 mb-2">
                          Notes
                        </p>
                        <p className="text-sm text-gray-700 whitespace-pre-wrap">
                          {task.description}
                        </p>
                      </div>
                    )}

                    <div className="rounded-2xl border border-emerald-100 bg-white p-4">
                      <p className="font-semibold text-emerald-800 mb-2">
                        Split details
                      </p>
                      <div className="space-y-1 text-xs">
                        <LabelValue
                          label="Is split parent"
                          value={task.isSplitParent ? "Yes" : "No"}
                        />
                        <LabelValue
                          label="Is split segment"
                          value={task.isSplitSegment ? "Yes" : "No"}
                        />
                        <LabelValue
                          label="Parent task ID"
                          value={task.parentTaskId || "N/A"}
                        />
                        <LabelValue
                          label="Segment"
                          value={
                            task.isSplitSegment
                              ? `${task.segmentIndex || "?"}/${task.segmentCount || "?"}`
                              : "N/A"
                          }
                        />
                        <LabelValue
                          label="Split segment count"
                          value={task.splitSegmentCount ?? "N/A"}
                        />
                        <LabelValue
                          label="Original estimate"
                          value={formatDuration(task.originalEstimatedMinutes)}
                        />
                        <LabelValue
                          label="Split at"
                          value={formatDateTime(task.splitAt)}
                        />
                        <LabelValue
                          label="Created from suggestion"
                          value={task.sourceWasSuggestion ? "Yes" : "No"}
                        />
                      </div>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6 text-sm text-gray-700">
                  <div className="rounded-2xl border border-emerald-100 bg-white p-4">
                    <p className="font-semibold text-emerald-800 mb-2">
                      Same-pattern totals
                    </p>
                    <div className="grid grid-cols-3 gap-3 text-xs">
                      <div className="rounded-xl border border-emerald-100 bg-emerald-50 p-3">
                        <p className="text-gray-500">Completed</p>
                        <p className="text-lg font-semibold text-emerald-800">
                          {aggStats.completed}
                        </p>
                      </div>
                      <div className="rounded-xl border border-amber-100 bg-amber-50 p-3">
                        <p className="text-gray-500">Missed</p>
                        <p className="text-lg font-semibold text-amber-800">
                          {aggStats.missed}
                        </p>
                      </div>
                      <div className="rounded-xl border border-blue-100 bg-blue-50 p-3">
                        <p className="text-gray-500">Docs</p>
                        <p className="text-lg font-semibold text-blue-800">
                          {aggStats.docCount}
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-2xl border border-emerald-100 bg-white p-4">
                    <p className="font-semibold text-emerald-800 mb-2">
                      Priority guidance
                    </p>
                    <div className="space-y-3 text-xs">
                      <span
                        className={`inline-flex rounded-full border px-3 py-1 font-semibold ${getRiskToneClasses(
                          priorityGuidance.tone
                        )}`}
                      >
                        {priorityGuidance.label}
                      </span>
                      <p className="text-gray-600">{priorityGuidance.description}</p>
                      <LabelValue
                        label="Current priority"
                        value={formatScore(displayPriorityScore, 2)}
                      />
                    </div>
                  </div>

                  <div className="rounded-2xl border border-emerald-100 bg-white p-4">
                    <p className="font-semibold text-emerald-800 mb-2">
                      Task guidance
                    </p>
                    <div className="space-y-3 text-xs">
                      <div>
                        <span
                          className={`inline-flex rounded-full border px-3 py-1 font-semibold ${getRiskToneClasses(
                            friendlyRisk.tone
                          )}`}
                        >
                          {friendlyRisk.label}
                        </span>
                        <p className="mt-2 text-gray-600">
                          {friendlyRisk.description}
                        </p>
                      </div>
                      <div>
                        <p className="font-semibold text-gray-700">Why</p>
                        <ul className="mt-1 list-disc space-y-1 pl-4 text-gray-600">
                          {taskInsightReasons.map((reason) => (
                            <li key={reason}>{reason}</li>
                          ))}
                        </ul>
                      </div>
                      <LabelValue
                        label="Suggested action"
                        value={suggestedAction}
                      />
                    </div>
                  </div>

                  <details className="rounded-2xl border border-emerald-100 bg-white p-4 lg:col-span-2">
                    <summary className="cursor-pointer text-sm font-semibold text-emerald-800">
                      Advanced model details
                    </summary>
                    <div className="mt-3 grid grid-cols-1 gap-3 text-xs text-gray-700 sm:grid-cols-2">
                      <LabelValue
                        label="Document priority score"
                        value={formatScore(priority?.final)}
                      />
                      <LabelValue
                        label="Priority active"
                        value={priority ? "Yes" : "No"}
                      />
                      <LabelValue
                        label="Stored task priority"
                        value={formatScore(storedTaskPriority)}
                      />
                      <LabelValue
                        label="Base weight"
                        value={formatScore(priority?.W, 3)}
                      />
                      <LabelValue
                        label="Deadline factor"
                        value={formatScore(priority?.EDF, 5)}
                      />
                      <LabelValue
                        label="Pattern confidence"
                        value={
                          patternConfidence != null
                            ? `${(patternConfidence * 100).toFixed(0)}% (${patternDocCount} doc${
                                patternDocCount === 1 ? "" : "s"
                              })`
                            : "N/A"
                        }
                      />
                      <LabelValue
                        label="Raw adaptive boost"
                        value={formatScore(rawAdaptiveBoost, 2)}
                      />
                      <LabelValue
                        label="Applied boost"
                        value={formatScore(priority?.adaptiveBoost, 2)}
                      />
                      <LabelValue
                        label="Task overrun ratio"
                        value={
                          taskOverrunRatio != null
                            ? `${taskOverrunRatio.toFixed(2)} (${describeOverrunRatio(
                                taskOverrunRatio
                              )})`
                            : "N/A"
                        }
                      />
                      <LabelValue
                        label="Overall completion rate"
                        value={formatPercent(patternStats?.completion_rate)}
                      />
                      <LabelValue
                        label="Logistic regression risk"
                        value={formatScore(logisticRegressionRisk, 2)}
                      />
                      <LabelValue
                        label="XGBoost risk"
                        value={formatScore(xgBoostRisk, 2)}
                      />
                      <LabelValue
                        label="Combined ML risk"
                        value={
                          combinedMlRisk != null
                            ? Number(combinedMlRisk).toFixed(2)
                            : "N/A"
                        }
                      />
                      <LabelValue
                        label="Historical missed"
                        value={patternStats?.historicalTotalMissed ?? "N/A"}
                      />
                      <LabelValue
                        label="Pending same-pattern tasks"
                        value={patternStats?.pendingTaskCount ?? "N/A"}
                      />
                      <LabelValue
                        label="Recent completion rate (last 4)"
                        value={formatPercent(patternStats?.recentCompletionRate)}
                      />
                      <LabelValue
                        label="Recovery unlocked"
                        value={patternStats?.recoveryUnlocked ? "Yes" : "No"}
                      />
                      <LabelValue
                        label="Suggest split"
                        value={patternStats?.suggestSplit ? "Yes" : "No"}
                      />
                      <LabelValue
                        label="Prevent new tasks"
                        value={patternStats?.preventNewTasks ? "Yes" : "No"}
                      />
                    </div>
                  </details>
                </div>

                {!isFinalized && task.mode !== "floating" && (
                  <div className="mb-6 rounded-2xl border border-emerald-100 bg-white p-4 text-sm text-gray-700">
                    <p className="font-semibold text-emerald-800 mb-1">
                      Automatic overrun tracking
                    </p>
                    <p className="text-xs text-gray-600">
                      Actual time is inferred automatically from the scheduled
                      start time up to the moment you mark this task completed.
                      Notifications help prompt that completion or missed update.
                    </p>
                  </div>
                )}

                {actionError && (
                  <p className="mb-6 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                    {actionError}
                  </p>
                )}

                <div className="flex flex-wrap gap-2">
                  {!isFinalized && (
                    <button
                      onClick={handleMarkCompleted}
                      disabled={actionLoading}
                      className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-xs font-semibold"
                    >
                      Mark Completed
                    </button>
                  )}

                  {!isFinalized && (
                    <button
                      onClick={handleMarkMissed}
                      disabled={actionLoading}
                      className="px-4 py-2 rounded-lg bg-amber-500 text-white text-xs font-semibold"
                    >
                      Mark Missed
                    </button>
                  )}

                  {!isFinalized && (
                    <button
                      onClick={() => navigate(`/tasks/${task.id}/edit`)}
                      className="px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-semibold"
                    >
                      Edit
                    </button>
                  )}

                  {!isFinalized &&
                    !task.isSplitSegment &&
                    task.estimatedMinutes >= 180 && (
                      <button
                        onClick={() => navigate(`/tasks/${task.id}/split`)}
                        className="px-4 py-2 rounded-lg bg-amber-600 text-white text-xs font-semibold"
                      >
                        Split Task
                      </button>
                    )}

                  <button
                    onClick={handleDelete}
                    className="px-4 py-2 rounded-lg bg-red-500 text-white text-xs font-semibold"
                  >
                    Delete
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </PageTransition>
  );
}
