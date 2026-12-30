import { useEffect, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import AuthIllustration from '../components/AuthIllustration.jsx';
import { API_URL, apiRequest } from '../services/api.js';

const API_BASE = API_URL.replace(/\/+$/, '');
const GOOGLE_OAUTH_URL = `${API_BASE}/api/auth/google`;
const GITHUB_OAUTH_URL = `${API_BASE}/api/auth/github`;

const OAUTH_ERROR_MESSAGES = {
  oauth_cancelled: 'Sign-in was cancelled. You can try again or use your email and password.',
  oauth_state_mismatch: 'Your sign-in session expired or could not be verified. Please try again.',
  oauth_email_unverified:
    'We could not verify an email address for that account. Please verify it with your provider or sign in with email.',
  oauth_not_configured: 'That sign-in provider is not currently available.',
  oauth_failed: 'We could not complete sign-in with that provider. Please try again.',
};

function formatOAuthError(code) {
  return OAUTH_ERROR_MESSAGES[code] || OAUTH_ERROR_MESSAGES.oauth_failed;
}

function GoogleIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" aria-hidden="true">
      <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65Z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.96-1.07 7.95-2.91l-3.87-3a7.17 7.17 0 0 1-10.67-3.77H1.42v3.09A12 12 0 0 0 12 24Z" />
      <path fill="#FBBC05" d="M5.41 14.32a7.2 7.2 0 0 1 0-4.64V6.59H1.42a12 12 0 0 0 0 10.82l3.99-3.09Z" />
      <path fill="#EA4335" d="M12 4.75c1.76 0 3.35.61 4.59 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.42 6.59l3.99 3.09A7.17 7.17 0 0 1 12 4.75Z" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4 shrink-0 text-[#363952]" aria-hidden="true">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.1.78-.25.78-.55v-2.16c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.78 0c2.2-1.49 3.16-1.18 3.16-1.18.63 1.58.24 2.75.12 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.66.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

function BrandSpark() {
  return (
    <svg viewBox="0 0 32 32" className="h-6 w-6 text-[#5A5FA8]" aria-hidden="true">
      <path fill="currentColor" d="M16 2c1.2 8.2 3.8 10.8 12 12-8.2 1.2-10.8 3.8-12 12-1.2-8.2-3.8-10.8-12-12 8.2-1.2 10.8-3.8 12-12Z" />
    </svg>
  );
}

export default function AuthPage() {
  const { login, register, demoLogin } = useAuth();

  const [mode, setMode] = useState('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [passwordFocused, setPasswordFocused] = useState(false);

  const [oauthProviders, setOauthProviders] = useState({
    google: false,
    github: false,
  });
  const [demoAvailable, setDemoAvailable] = useState(() => !import.meta.env.PROD);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isSignUp = mode === 'register';
  const hasOAuth = oauthProviders.google || oauthProviders.github;
  const oauthGridClass =
    oauthProviders.google && oauthProviders.github ? 'grid-cols-2' : 'grid-cols-1';

  useEffect(() => {
    let active = true;
    let hasAuthError = false;

    const params = new URLSearchParams(window.location.search);
    const authError = params.get('authError');
    if (authError) {
      hasAuthError = true;
      setError(formatOAuthError(authError));
      params.delete('authError');
      const nextSearch = params.toString();
      const cleanedUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', cleanedUrl);
    }

    apiRequest('/api/auth/providers')
      .then((data) => {
        if (!active) return;
        setOauthProviders({
          google: Boolean(data?.google),
          github: Boolean(data?.github),
        });
        if (typeof data?.demo === 'boolean') {
          setDemoAvailable(data.demo);
        }
      })
      .catch(() => {
        if (!active || hasAuthError) return;
        setError('Unable to reach the authentication service. Please check your connection and try again.');
      });

    return () => {
      active = false;
    };
  }, []);

  function switchMode(nextMode) {
    setMode(nextMode);
    setError('');
    setConfirmPassword('');
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');

    if (isSignUp && password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setBusy(true);
    try {
      if (isSignUp) {
        await register({ email, password });
      } else {
        await login({ email, password, rememberMe });
      }
      setPassword('');
      setConfirmPassword('');
    } catch (err) {
      setError(err.message || 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDemo() {
    setError('');
    setBusy(true);
    try {
      await demoLogin('demo.user@wcmih.local');
    } catch (err) {
      if (err?.status === 403) {
        setDemoAvailable(false);
        setError('Demo login is disabled on this server. Please sign in or create an account.');
      } else {
        setError(err.message || 'Demo login failed.');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 flex items-center justify-center overflow-hidden bg-gradient-to-br from-[#F6F4FB] via-[#FCF8F4] to-[#EFF7F5] p-3 text-[#2F3349] sm:p-4">
      <div className="grid h-full max-h-[590px] w-full max-w-[1020px] grid-cols-1 grid-rows-1 gap-3 overflow-hidden rounded-[26px] border border-[#E9E6F4] bg-white/85 p-3 shadow-[0_24px_70px_rgba(74,79,115,0.08)] backdrop-blur-sm md:grid-cols-12">
        {/* Left: Dedicated Pastel Illustration Stage */}
        <div className="hidden h-full min-h-0 overflow-hidden md:col-span-6 md:flex lg:col-span-7">
          <AuthIllustration mode={mode} hideEyes={passwordFocused && !showPassword} />
        </div>

        {/* Right: Compact Fit-to-Screen Login / Sign Up Panel */}
        <div className="flex h-full min-h-0 flex-col justify-between overflow-y-auto rounded-[20px] bg-white px-6 py-5 sm:px-8 md:col-span-6 lg:col-span-5">
          <div className="my-auto">
            <div className="flex flex-col items-center text-center">
              <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-xl bg-[#F3F1FC]">
                <BrandSpark />
              </div>
              <h1 className="text-2xl font-bold tracking-tight text-[#2B2E45]">
                {isSignUp ? 'Create an account' : 'Welcome back!'}
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-[#767A96]">
                Smart AI routing picks the right model per prompt to save your quota.
              </p>
            </div>

            <form onSubmit={handleSubmit} className="mt-4 space-y-3">
              <div>
                <label htmlFor="auth-email" className="block text-[11px] font-medium text-[#6B708C]">
                  Email
                </label>
                <input
                  id="auth-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="mt-0.5 w-full border-b border-[#DDDCEB] bg-transparent pb-1.5 pt-0.5 text-sm text-[#2B2E45] placeholder:text-[#A8ACC2] transition-colors focus:border-[#7B74D6] focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="auth-password" className="block text-[11px] font-medium text-[#6B708C]">
                  Password
                </label>
                <div className="relative mt-0.5">
                  <input
                    id="auth-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={6}
                    autoComplete={isSignUp ? 'new-password' : 'current-password'}
                    value={password}
                    onFocus={() => setPasswordFocused(true)}
                    onBlur={() => setPasswordFocused(false)}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={isSignUp ? 'At least 6 characters' : '••••••••'}
                    className="w-full border-b border-[#DDDCEB] bg-transparent pb-1.5 pr-8 pt-0.5 text-sm text-[#2B2E45] placeholder:text-[#A8ACC2] transition-colors focus:border-[#7B74D6] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-0 top-1/2 -translate-y-1/2 cursor-pointer p-1 text-[#8D91AA] transition-colors hover:text-[#3E425E]"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {isSignUp && (
                <div>
                  <label htmlFor="auth-confirm-password" className="block text-[11px] font-medium text-[#6B708C]">
                    Confirm Password
                  </label>
                  <input
                    id="auth-confirm-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={6}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onFocus={() => setPasswordFocused(true)}
                    onBlur={() => setPasswordFocused(false)}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter your password"
                    className="mt-0.5 w-full border-b border-[#DDDCEB] bg-transparent pb-1.5 pt-0.5 text-sm text-[#2B2E45] placeholder:text-[#A8ACC2] transition-colors focus:border-[#7B74D6] focus:outline-none"
                  />
                </div>
              )}

              {!isSignUp && (
                <div className="flex items-center pt-0.5 text-xs">
                  <label className="flex cursor-pointer items-center gap-2 text-[#6B708C] select-none">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-[#D4D2E6] accent-[#6B65C7]"
                    />
                    Keep me signed in (24h session)
                  </label>
                </div>
              )}

              {error && (
                <div role="alert" className="rounded-lg border border-[#F5C6CB] bg-[#FFF5F5] px-3 py-1.5 text-xs font-medium text-[#B84752]">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full cursor-pointer rounded-full bg-[#3A3E59] py-2.5 text-sm font-semibold text-white shadow-[0_6px_16px_rgba(58,62,89,0.16)] transition-all hover:bg-[#4B5072] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busy
                  ? isSignUp
                    ? 'Creating account...'
                    : 'Signing in...'
                  : isSignUp
                    ? 'Sign Up'
                    : 'Log In'}
              </button>

              {hasOAuth && (
                <div className={`grid gap-2.5 ${oauthGridClass}`}>
                  {oauthProviders.google && (
                    <a
                      href={GOOGLE_OAUTH_URL}
                      aria-disabled={busy}
                      onClick={(e) => {
                        if (busy) e.preventDefault();
                      }}
                      className={`flex items-center justify-center gap-2 rounded-full border border-[#ECEAF5] bg-[#F8F7FC] py-2 text-xs font-semibold text-[#3C405B] transition-colors hover:bg-[#EFECF9] ${
                        busy ? 'pointer-events-none opacity-60' : 'cursor-pointer'
                      }`}
                    >
                      <GoogleIcon />
                      Continue with Google
                    </a>
                  )}
                  {oauthProviders.github && (
                    <a
                      href={GITHUB_OAUTH_URL}
                      aria-disabled={busy}
                      onClick={(e) => {
                        if (busy) e.preventDefault();
                      }}
                      className={`flex items-center justify-center gap-2 rounded-full border border-[#ECEAF5] bg-[#F8F7FC] py-2 text-xs font-semibold text-[#3C405B] transition-colors hover:bg-[#EFECF9] ${
                        busy ? 'pointer-events-none opacity-60' : 'cursor-pointer'
                      }`}
                    >
                      <GitHubIcon />
                      Continue with GitHub
                    </a>
                  )}
                </div>
              )}
            </form>

            {demoAvailable && (
              <div className="mt-3.5 border-t border-[#F1EFF8] pt-3 text-center">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleDemo}
                  className="w-full cursor-pointer rounded-full border border-[#E5E2F2] bg-[#FAF9FD] py-2 text-xs font-semibold text-[#555975] transition-colors hover:border-[#C5BFEA] hover:bg-[#F3F0FB] hover:text-[#2B2E45] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Try a Demo
                </button>
              </div>
            )}
          </div>

          <div className="mt-3 text-center">
            <p className="text-xs text-[#787C96]">
              {isSignUp ? 'Already have an account? ' : "Don't have an account? "}
              <button
                type="button"
                onClick={() => switchMode(isSignUp ? 'login' : 'register')}
                className="cursor-pointer font-semibold text-[#4B46A3] underline-offset-4 hover:underline"
              >
                {isSignUp ? 'Log In' : 'Sign Up'}
              </button>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
