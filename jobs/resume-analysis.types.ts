import { z } from "zod";

export const ResumeAnalysisJobSchema = z.object({
  resumePath: z.string().min(1).optional(), 
  resumeText: z.string().min(10).optional(),
  candidateHint: z.string().optional(),
  maxChars: z.number().int().positive().default(35_000),
});

export type ResumeAnalysisJob = z.infer<typeof ResumeAnalysisJobSchema>;

export const JOB_RESUME_ANALYSIS = "resume.analysis.run";
export const JOB_RESUME_ANALYSIS_COMPLETE = `${JOB_RESUME_ANALYSIS}.complete`;
