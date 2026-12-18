import { ConnectionLoading } from "./components/ui/connection-loading";
import { SkeletonLines } from "./components/ui/skeleton";
import { resumeClerkSession } from "./clerk-session-resume";
import { exchangeSession, linkWebSession } from "./http";
import { Button } from "./components/ui/button";
import { ClerkProvider, SignIn, UserProfile, useAuth, useClerk, useUser } from "@clerk/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { clerkAppearance, clerkProfileAppearance } from "./theme/clerk";
import { useEffect, useState, type ReactNode } from "react";
import { Result } from "better-result";

export { signOutActiveClerk } from "./clerk-signout";
import { registerClerkSignOut } from "./clerk-signout";
import { registerConnectionCredentials } from "./connection-credentials";

function RegisterClerk({ children }: { children: ReactNode }) {
  const clerk = useClerk();
  useEffect(() => registerClerkSignOut(() => clerk.signOut()), [clerk]);
  return children;
}

function Provider({ publishableKey, children }: { publishableKey: string; children: ReactNode }) {
  return (
    <ClerkProvider publishableKey={publishableKey} appearance={clerkAppearance}>
      <RegisterClerk>{children}</RegisterClerk>
    </ClerkProvider>
  );
}

function RegisterCredentials() {
  const { getToken, isLoaded } = useAuth();
  useEffect(() => {
    if (!isLoaded) return;
    return registerConnectionCredentials(() => getToken({ skipCache: true }));
  }, [getToken, isLoaded]);
  return null;
}

// Mounted for every session state so a rejected Lilac session can be replaced from a live Clerk one.
export function ClerkCredentials({ publishableKey }: { publishableKey: string }) {
  return (
    <Provider publishableKey={publishableKey}>
      <RegisterCredentials />
    </Provider>
  );
}

function SignInView({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const { isLoaded, isSignedIn, getToken } = useAuth();
  const clerk = useClerk();
  const [resuming, setResuming] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    const controller = new AbortController();
    setResuming(true);
    setError("");
    void resumeClerkSession({
      getToken: () => getToken({ skipCache: true }),
      establish: exchangeSession,
      signal: controller.signal,
      onSignedIn,
      onError: setError,
    }).then(() => {
      if (!controller.signal.aborted) setResuming(false);
    });
    return () => controller.abort();
  }, [isLoaded, isSignedIn, getToken, onSignedIn, attempt]);
  async function switchAccount() {
    setBusy(true);
    setError("");
    const result = await Result.tryPromise({
      try: () => clerk.signOut(),
      catch: () => new Error("Could not sign out. Try again."),
    });
    setBusy(false);
    result.match({ ok: () => {}, err: (failure) => setError(failure.message) });
  }
  if (!isLoaded) return <ConnectionLoading />;
  if (isSignedIn && resuming) return <ConnectionLoading />;
  if (isSignedIn)
    return (
      <div className="login-form grid gap-4">
        <Button type="button" onClick={() => setAttempt((value) => value + 1)}>
          Retry connection
        </Button>
        <Button
          type="button"
          disabled={busy}
          onClick={() => {
            void switchAccount();
          }}
        >
          Use another account
        </Button>
        {error ? <p role="alert">{error}</p> : null}
      </div>
    );
  return <ClerkSignIn />;
}

export function ClerkLogin({
  publishableKey,
  onSignedIn,
}: {
  publishableKey: string;
  onSignedIn: () => Promise<void>;
}) {
  return (
    <Provider publishableKey={publishableKey}>
      <SignInView onSignedIn={onSignedIn} />
    </Provider>
  );
}

function ClerkSignIn() {
  return (
    <SignIn
      routing="hash"
      withSignUp={false}
      transferable={false}
      forceRedirectUrl={location.pathname + location.search}
    />
  );
}

function AccountView({ onSessionReplaced }: { onSessionReplaced: () => void }) {
  const { isLoaded, isSignedIn, sessionId, getToken } = useAuth();
  // Signing in again here starts a new Clerk session. Signing this device out later has to end it.
  const link = useQuery({
    queryKey: ["clerk-session-link", sessionId],
    queryFn: async () => {
      const linked = await linkWebSession(await getToken());
      // The open workspace still belongs to the previous session, even if Settings closed meanwhile.
      if (linked.created) onSessionReplaced();
      return linked;
    },
    enabled: !!sessionId,
    staleTime: "static",
    gcTime: Infinity,
    // Offline, a retry fails visibly instead of waiting in silence.
    networkMode: "always",
  });
  const { user } = useUser();
  const queries = useQueryClient();
  const updatedAt = user?.updatedAt?.getTime();
  useEffect(() => {
    if (!updatedAt) return;
    async function refreshProfile() {
      await Promise.all([
        queries.invalidateQueries({ queryKey: ["profile"] }),
        queries.invalidateQueries({ queryKey: ["participants"] }),
        queries.invalidateQueries({ queryKey: ["external", "read"] }),
      ]);
    }
    void refreshProfile();
  }, [queries, updatedAt]);
  // Lilac sessions outlive Clerk's, and Clerk only edits an account it has a session for.
  if (isLoaded && !isSignedIn)
    return (
      <div className="grid gap-4">
        <p className="text-muted-foreground">Sign in again to manage your account.</p>
        <ClerkSignIn />
      </div>
    );
  return (
    <div className="grid gap-4">
      {link.errorUpdateCount > 0 && !link.isSuccess ? (
        <div role="alert" className="flex items-center justify-between gap-4 text-sm">
          <span>Could not update this device's sign-in.</span>
          <Button
            variant="outline"
            size="sm"
            disabled={link.isFetching}
            onClick={() => {
              void link.refetch();
            }}
          >
            {link.isFetching ? "Trying again…" : "Try again"}
          </Button>
        </div>
      ) : null}
      <UserProfile
        routing="hash"
        appearance={clerkProfileAppearance}
        fallback={<SkeletonLines label="Loading account" lines={5} className="py-2" />}
      />
    </div>
  );
}

export function ClerkAccount({
  publishableKey,
  onSessionReplaced,
}: {
  publishableKey: string;
  onSessionReplaced: () => void;
}) {
  return (
    <Provider publishableKey={publishableKey}>
      <AccountView onSessionReplaced={onSessionReplaced} />
    </Provider>
  );
}
