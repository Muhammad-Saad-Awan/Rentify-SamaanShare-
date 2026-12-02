"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2Icon } from "lucide-react";
import { signIn } from "next-auth/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";

import { FormAlert } from "@/components/ui/form-alert";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { getAuthErrorMessage } from "@/lib/auth/errors";
import { loginSchema } from "@/lib/validations/auth";

import type { LoginInput } from "@/lib/validations/auth";

interface LoginFormProps {
  /** Already sanitised by the page - never trust the raw query parameter. */
  callbackUrl: string;
  /**
   * Whether to offer the reset link.
   *
   * Decided on the server by `isEmailEnabled()` and passed down, exactly like the Google button: the
   * variable it depends on is unprefixed and must not reach the browser. Without a transport the
   * link would lead to a form that accepts an address and silently sends nothing, so it is not shown
   * at all - and `/forgot-password` 404s for the same reason, covering a direct visit.
   */
  showForgotPassword: boolean;
}

function LoginForm({ callbackUrl, showForgotPassword }: LoginFormProps) {
  const router = useRouter();

  /**
   * Errors that belong to the submission rather than to a single field. Field
   * errors live in `formState.errors`; this is for "incorrect email or
   * password", which cannot be attributed to either input without leaking which
   * one was wrong.
   */
  const [formError, setFormError] = useState<string | null>(null);
  /**
   * Whether the failure was a wrong email or password, as opposed to a suspended account or an
   * outage. Only that one is answered by resetting the password, so only that one offers it.
   */
  const [wrongCredentials, setWrongCredentials] = useState(false);

  const form = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: "", password: "" },
  });

  const { errors, isSubmitting } = form.formState;

  async function onSubmit(values: LoginInput) {
    setFormError(null);
    setWrongCredentials(false);

    /**
     * Drops a stale `?error=` banner from an earlier attempt. The page renders that banner from
     * the URL, so after a failed Google sign-in it stayed on screen through a password sign-in -
     * which then looked as if the password had produced the Google error. A new attempt answers
     * for itself: its own failure, if any, appears in `formError` below.
     */
    const url = new URL(window.location.href);

    if (url.searchParams.has("error")) {
      url.searchParams.delete("error");
      router.replace(`${url.pathname}${url.search}`, { scroll: false });
    }

    /**
     * `redirect: false` keeps us on the page so a bad password can be shown
     * inline instead of bouncing through `/login?error=`. The trade-off is that
     * we own the post-success navigation.
     */
    const result = await signIn("credentials", {
      email: values.email,
      password: values.password,
      redirect: false,
    });

    if (!result || result.error) {
      setFormError(getAuthErrorMessage(result?.error));
      setWrongCredentials(result?.error === "CredentialsSignin");
      return;
    }

    /**
     * `refresh()` before `push()` matters. The session cookie was set by the
     * fetch above, but Server Components already rendered for this navigation
     * were cached without it - without a refresh the destination can paint as
     * signed-out.
     */
    router.refresh();
    router.push(callbackUrl);
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
      <FieldGroup>
        {formError && (
          <FormAlert tone="error">
            {formError}
            {/*
              The moment someone most needs the reset link is right after a wrong password, and the
              small one beside the label is easy to miss from here.
            */}
            {wrongCredentials && showForgotPassword && (
              <>
                {" "}
                <Link
                  href="/forgot-password"
                  className="font-medium underline underline-offset-4"
                >
                  Forgot your password?
                </Link>
              </>
            )}
          </FormAlert>
        )}

        <Field data-invalid={Boolean(errors.email)}>
          <FieldLabel htmlFor="email">Email</FieldLabel>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            aria-invalid={Boolean(errors.email)}
            disabled={isSubmitting}
            {...form.register("email")}
          />
          <FieldError errors={[errors.email]} />
        </Field>

        <Field data-invalid={Boolean(errors.password)}>
          <div className="flex items-baseline justify-between gap-2">
            <FieldLabel htmlFor="password">Password</FieldLabel>

            {/* Rendered only when a transport exists - see the note on the prop. */}
            {showForgotPassword && (
              <Link
                href="/forgot-password"
                className="text-muted-foreground hover:text-foreground rounded-sm text-xs font-medium underline underline-offset-4"
              >
                Forgot password?
              </Link>
            )}
          </div>

          <PasswordInput
            id="password"
            autoComplete="current-password"
            aria-invalid={Boolean(errors.password)}
            disabled={isSubmitting}
            {...form.register("password")}
          />
          <FieldError errors={[errors.password]} />
        </Field>

        <Button
          type="submit"
          size="lg"
          className="mt-1 w-full"
          disabled={isSubmitting}
        >
          {isSubmitting && <Loader2Icon className="animate-spin" />}
          {isSubmitting ? "Signing in…" : "Sign in"}
        </Button>
      </FieldGroup>
    </form>
  );
}

export { LoginForm };
