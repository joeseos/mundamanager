'use client';

import { signUpAction } from "@/app/actions/auth";
import { FormMessage } from "@/components/form-message";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useRef, useState } from "react";
import TurnstileWidget, { type TurnstileHandle } from "@/components/turnstile-widget";
import {
  EMPTY_PASSWORD_REQUIREMENTS,
  PASSWORD_ERROR_MESSAGE,
  checkPasswordRequirements,
  isPasswordValid,
} from "@/utils/auth";
import { LuEye, LuEyeOff } from "react-icons/lu";
import { RiErrorWarningFill } from "react-icons/ri";

export default function SignUp() {
  return (
    <Suspense>
      <SignUpContent />
    </Suspense>
  );
}

function SignUpContent() {
  const searchParams = useSearchParams();
  const [passwordError, setPasswordError] = useState<string>("");
  const [usernameError, setUsernameError] = useState<string>("");
  const [emailError, setEmailError] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const router = useRouter();
  const [passwordRequirements, setPasswordRequirements] = useState(EMPTY_PASSWORD_REQUIREMENTS);
  const turnstileRef = useRef<TurnstileHandle>(null);

  const message = searchParams.get('message');
  const urlError = searchParams.get('error');

  const validateEmail = (email: string): boolean => {
    // Top-level domains are letters only (or xn-- for non-Latin ones), so typos like "gmail.com2" are caught.
    const emailRegex = /^[^\s@]+@[^\s@]+\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i;
    return emailRegex.test(email);
  };

  const handleEmailChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const email = e.target.value;
    // Only show error if email is not empty and invalid
    // Clear error if email is empty or valid
    if (email && !validateEmail(email)) {
      setEmailError("Please enter a valid email address");
    } else {
      setEmailError("");
    }
  };

  const handleUsernameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const username = e.target.value;
    // Only show error if username is not empty and invalid
    // Clear error if username is empty or valid
    const isValidUsername = /^[a-zA-Z0-9_-]{3,20}$/.test(username);
    if (username && !isValidUsername) {
      setUsernameError("Must be 3-20 characters and can only contain letters, numbers, underscores, and hyphens");
    } else {
      setUsernameError("");
    }
  };

  if (message) {
    return (
      <main className="flex flex-col items-center">
        <div className="container mx-auto max-w-4xl w-full px-4">
          <div className="flex flex-col items-center justify-center text-white text-center">
            <p className="text-lg mb-4">
              {message}
            </p>
            <Link href="/sign-in" prefetch={false} className="text-lg text-white hover:underline">
              Sign in here once verified
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmitting) return;

    setIsSubmitting(true);
    const formData = new FormData(e.currentTarget);
    const password = formData.get('password') as string;
    const username = formData.get('username') as string;
    const email = formData.get('email') as string;

    const isValidUsername = /^[a-zA-Z0-9_-]{3,20}$/.test(username);
    if (!isValidUsername) {
      setUsernameError("Must be 3-20 characters and can only contain letters, numbers, underscores, and hyphens");
      setIsSubmitting(false);
      return;
    }

    if (!validateEmail(email)) {
      setEmailError("Please enter a valid email address");
      setIsSubmitting(false);
      return;
    }

    if (!isPasswordValid(password)) {
      setPasswordError(PASSWORD_ERROR_MESSAGE);
      setIsSubmitting(false);
      return;
    }

    setPasswordError("");
    setUsernameError("");
    setEmailError("");

    try {
      const result = await signUpAction(formData);
      if (result?.message) {
        router.push(`/sign-up?message=${encodeURIComponent(result.message)}`);
      } else if (result?.error) {
        if (result.error.includes("Username already taken")) {
          // Checked before Supabase sees the token, so it is still usable
          setUsernameError(result.error);
        } else {
          // This attempt may have consumed the token, so a retry needs a fresh one.
          turnstileRef.current?.reset();
          if (result.error.includes("email is already registered")) {
            setEmailError("This email is already registered. Please sign in instead");
          } else {
            router.push(`/sign-up?error=${encodeURIComponent(result.error)}`);
          }
        }
      }
    } catch (error: any) {
      if (!error.digest?.includes('NEXT_REDIRECT')) {
        turnstileRef.current?.reset();
        router.push('/sign-up?error=Something went wrong. Please try again');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="flex flex-col items-center">
      <div className="container mx-auto max-w-4xl w-full px-4">
        <form 
          className="flex flex-col w-full max-w-sm mx-auto text-white"
          // POST, so a submit before hydration keeps the password out of the URL
          method="post"
          onSubmit={handleSubmit}
          noValidate
        >
          <h1 className="text-2xl font-medium text-white mb-2 text-center">Sign Up</h1>
          <p className="text-sm text-white mb-8 text-center">
            Already have an account?{" "}
            <Link className="text-white font-medium underline" href="/sign-in" prefetch={false}>
              Sign in
            </Link>
          </p>
          <div className="flex flex-col gap-4">
            <div>
              <Label htmlFor="username" className="text-white">Username</Label>
              <Input
                id="username"
                name="username"
                type="text"
                placeholder="your_username"
                required
                className="text-foreground mt-1"
                minLength={3}
                maxLength={20}
                autoComplete="username"
                onChange={handleUsernameChange}
              />
              {usernameError && (
                <p className="text-red-400 text-sm mt-1 flex items-start gap-1">
                  <RiErrorWarningFill className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
                  {usernameError}
                </p>
              )}
            </div>

            <div>
              <Label htmlFor="email" className="text-white">Email</Label>
              <Input 
                id="email"
                name="email" 
                type="email"
                placeholder="you@example.com" 
                required 
                className="text-foreground mt-1" 
                autoComplete="email"
                onChange={handleEmailChange}
              />
              {emailError && (
                <p className="text-red-400 text-sm mt-1 flex items-start gap-1">
                  <RiErrorWarningFill className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
                  {emailError}
                </p>
              )}
            </div>
            
            <div>
              <Label htmlFor="password" className="text-white">Password</Label>
              <div className="relative mt-1">
                <Input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  name="password"
                  placeholder="••••••••"
                  minLength={6}
                  required
                  className="text-foreground pr-10"
                  onChange={(e) => setPasswordRequirements(checkPasswordRequirements(e.target.value))}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  onMouseDown={() => setShowPassword(true)}
                  onMouseUp={() => setShowPassword(false)}
                  onMouseLeave={() => setShowPassword(false)}
                  onTouchStart={() => setShowPassword(true)}
                  onTouchEnd={() => setShowPassword(false)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors select-none touch-none"
                  aria-label="Hold to reveal password"
                >
                  {showPassword ? (
                    <LuEyeOff className="h-5 w-5" />
                  ) : (
                    <LuEye className="h-5 w-5" />
                  )}
                </button>
              </div>
              {passwordError && (
                <p className="text-red-400 text-sm mt-1">{passwordError}</p>
              )}
              <div className="mt-2 text-sm space-y-1">
                <p className={passwordRequirements.hasMinLength ? "text-green-500" : "text-gray-400"}>
                  ✓ At least 6 characters
                </p>
                <p className={passwordRequirements.hasLowerCase ? "text-green-500" : "text-gray-400"}>
                  ✓ One lowercase letter
                </p>
                <p className={passwordRequirements.hasUpperCase ? "text-green-500" : "text-gray-400"}>
                  ✓ One uppercase letter
                </p>
                <p className={passwordRequirements.hasNumber ? "text-green-500" : "text-gray-400"}>
                  ✓ One number
                </p>
                <p className={passwordRequirements.hasSpecialChar ? "text-green-500" : "text-gray-400"}>
                  ✓ One special character (!@#$%^&*()_+-=[]{}|;:,&lt;&gt;?~)
                </p>
              </div>
            </div>

            <div className="mt-2 flex justify-center">
              <TurnstileWidget ref={turnstileRef} />
            </div>
            <button
              type="submit"
              className="bg-neutral-900 text-white px-4 py-2 rounded-sm hover:bg-gray-800 transition-colors mt-2 disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={isSubmitting}
            >
              {isSubmitting ? 'Signing Up...' : 'Sign Up'}
            </button>
            {urlError && <FormMessage message={{ error: urlError }} />}
          </div>
        </form>
      </div>
    </main>
  );
}