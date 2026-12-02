// Admin AI chat history + stats (GET/DELETE /v1/admin/chat-history/*)

export interface ChatHistoryMember {
  userId: string;
  fullName: string | null;
  phone: string | null;
  sessionCount: number;
  lastChatAt: string;
}

export interface ChatHistoryMembersPage {
  items: ChatHistoryMember[];
  total: number;
  nextOffset: number | null;
}

export interface ChatHistorySessionMeta {
  id: string;
  title: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatHistoryMemberSessions {
  member: ChatHistoryMember;
  sessions: ChatHistorySessionMeta[];
}

export interface ChatHistoryMessage {
  role: "user" | "assistant";
  content: string;
  /** null when the stored timestamp is missing or unparseable */
  timestamp: string | null;
  /** Assistant structured payload, passed through by the backend; re-validated before render. */
  structured?: unknown;
}

export interface ChatHistorySessionDetail {
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
  messages: ChatHistoryMessage[];
  owner: { userId: string; fullName: string | null; phone: string | null };
}

export type ChatStatsDays = 7 | 30 | 90;

export interface ChatStatsKpi {
  value: number;
  previous: number;
}

export interface ChatStats {
  days: ChatStatsDays;
  from: string;
  to: string;
  kpis: {
    totalSessions: ChatStatsKpi;
    totalQuestions: ChatStatsKpi;
    membersUsedAi: { value: number; activeAccounts: number };
    active7d: ChatStatsKpi;
  };
  daily: { date: string; questions: number }[];
  hourly: { hour: number; questions: number }[];
  top: {
    userId: string;
    fullName: string | null;
    phone: string | null;
    questions: number;
    sessions: number;
    lastChatAt: string;
  }[];
  recent: {
    sessionId: string;
    userId: string;
    fullName: string | null;
    question: string;
    at: string;
  }[];
}
