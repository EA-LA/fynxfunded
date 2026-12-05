// Local preview only: a signed-in example user (no real sign-in).
import type { ReactNode } from "react";
import { USER_ID } from "./fixtures";
const user = { userId: USER_ID, email: "preview@example.com", fullName: "Preview Trader", nickname: "", country: "", createdAt: new Date().toISOString(), emailVerified: true, kycStatus: "verified" as const, provider: "email" as const, twoFactorEnabled: false };
const noop = async () => undefined;
const value = { user, loading: false, signUp: async () => ({}) as never, signIn: noop, signInWithGoogle: noop, signInWithApple: noop, signOut: noop, resetPassword: noop, updatePassword: noop, sendEmailVerification: noop, refreshUser: noop };
export const AuthProvider = ({ children }: { children: ReactNode }) => <>{children}</>;
export const useAuth = () => value;
