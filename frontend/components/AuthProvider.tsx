"use client";

import { Profile, SessionUser } from "@/types";
import { createContext, ReactNode, useContext } from "react";

interface AuthState {
    user: SessionUser | null;
    profile: Profile | null;
}

const AuthContext = createContext<AuthState>({ user: null, profile: null });

export function AuthProvider({
    children,
    user,
    profile,
}: {
    children: ReactNode;
    user: SessionUser | null;
    profile: Profile | null;
}) {
    return (
        <AuthContext.Provider value={{ user, profile }}>
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    return useContext(AuthContext);
}
