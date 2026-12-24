"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { toast } from "sonner";
import { IWorkflowHistoryModel, IWorkflowResult } from "@/app/interfaces/workflow-history";
import { SettingsService } from "@/app/services/settings-service";
import { createWorkflowPoller, isTerminal, readStatus } from "@/lib/workflow-polling";

interface WorkflowDataContextType {
    runningWorkflows: IWorkflowHistoryModel[];
    cancellingWorkflows: string[];
    workflowsCompleted: IWorkflowResult[];
    addRunningWorkflow: (w: IWorkflowHistoryModel) => void;
    addCompletedWorkflow: (w: IWorkflowResult) => void;
    setCancellingWorkflow: (promptId: string) => void;
    removeRunningWorkflow: (promptId: string) => void;
    removeCancellingWorkflow: (promptId: string) => void;
}

const WorkflowDataContext = createContext<WorkflowDataContextType>({
    runningWorkflows: [],
    cancellingWorkflows: [],
    workflowsCompleted: [],
    addRunningWorkflow: () => { },
    addCompletedWorkflow: () => { },
    setCancellingWorkflow: () => { },
    removeRunningWorkflow: () => { },
    removeCancellingWorkflow: () => { },
});

export const useWorkflowData = () => {
    return useContext(WorkflowDataContext);
};

export const WorkflowDataProvider = ({ children }: { children: React.ReactNode }) => {
    const { getToken, isSignedIn } = useAuth();
    const [runningWorkflows, setRunningWorkflows] = useState<IWorkflowHistoryModel[]>([]);
    const [workflowsCompleted, setWorkflowsCompleted] = useState<IWorkflowResult[]>([]);
    const [cancellingWorkflows, setCancellingWorkflowsState] = useState<string[]>([]);
    const poller = useRef<ReturnType<typeof createWorkflowPoller> | null>(null);
    const finished = useRef(new Set<string>());
    const token = useRef(getToken);

    useEffect(() => {
        token.current = getToken;
    }, [getToken]);

    const publishResults = useCallback((rows: IWorkflowResult[]) => {
        const fresh = rows.filter(row => !finished.current.has(row.promptId));
        if (!fresh.length) return;
        fresh.forEach(row => finished.current.add(row.promptId));
        setWorkflowsCompleted(fresh);
    }, []);

    useEffect(() => {
        if (!isSignedIn) return;
        const base = new SettingsService().getApiUrl() + "/workflow/infer/";
        const auth = () => token.current({ template: "long_token" });
        const controller = new AbortController();
        const tracker = createWorkflowPoller((ids, signal) => {
            const query = new URLSearchParams();
            ids.forEach(id => query.append("prompt_ids", id));
            return readStatus(base + "?" + query, auth, signal);
        }, ({ running, completed, unavailable, error }) => {
            setRunningWorkflows(running);
            setCancellingWorkflowsState(current =>
                current.filter(id => running.some(job => job.promptId === id)));
            publishResults(completed);
            if (error || unavailable) {
                toast.error("Some status checks stopped. Check your history before submitting again.");
            }
        });
        poller.current = tracker;

        // A socket result can arrive while the initial snapshot is in flight.
        void readStatus(base + "running", auth, controller.signal)
            .then(rows => tracker.track(rows.filter(row => !finished.current.has(row.promptId))))
            .catch(() => {
                if (!controller.signal.aborted) toast.error("Could not load active jobs. Check your history.");
            });

        return () => {
            controller.abort();
            tracker.dispose();
            poller.current = null;
        };
    }, [isSignedIn, publishResults]);

    const addRunningWorkflow = (workflow: IWorkflowHistoryModel) => {
        if (!finished.current.has(workflow.promptId)) poller.current?.track([workflow]);
    };

    const addCompletedWorkflow = (result: IWorkflowResult) => {
        if (!isTerminal(result)) return;
        poller.current?.remove(result.promptId);
        publishResults([result]);
    };

    const setCancellingWorkflow = (promptId: string) => {
        setCancellingWorkflowsState(prev => [...prev, promptId]);
    };

    const removeCancellingWorkflow = (promptId: string) => {
        setCancellingWorkflowsState(prev => prev.filter(id => id !== promptId));
    };

    const removeRunningWorkflow = (promptId: string) => {
        poller.current?.remove(promptId);
        removeCancellingWorkflow(promptId);
    };

    return (
        <WorkflowDataContext.Provider value={{
            runningWorkflows,
            cancellingWorkflows,
            workflowsCompleted,
            addRunningWorkflow,
            addCompletedWorkflow,
            setCancellingWorkflow,
            removeRunningWorkflow,
            removeCancellingWorkflow,
        }}>
            {children}
        </WorkflowDataContext.Provider>
    );
};
