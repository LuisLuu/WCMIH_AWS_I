// Option A: Drop your own art in client/public/images/ and set both paths here.
// Leave empty ('') to use the built-in pastel geometric characters.
const CUSTOM_IMAGES = {
  login: '',  // e.g. '/images/auth-login.webp'
  signup: '', // e.g. '/images/auth-signup.webp'
};

// 'contain' = floating illustration over pastel stage
// 'cover'   = full-bleed image filling the entire left panel edge-to-edge
const IMAGE_FIT = 'contain';

export default function AuthIllustration({ mode = 'login', hideEyes = false }) {
  const isSignUp = mode === 'register';
  const useCustomImages = Boolean(CUSTOM_IMAGES.login && CUSTOM_IMAGES.signup);

  if (useCustomImages && IMAGE_FIT === 'cover') {
    return (
      <div className="relative h-full w-full overflow-hidden rounded-[20px] bg-[#F3EFFC] select-none">
        <img
          src={CUSTOM_IMAGES.login}
          alt="Login illustration"
          className={`absolute inset-0 h-full w-full object-cover transition-all duration-500 ${
            isSignUp ? 'scale-105 opacity-0' : 'scale-100 opacity-100'
          }`}
        />
        <img
          src={CUSTOM_IMAGES.signup}
          alt="Sign up illustration"
          className={`absolute inset-0 h-full w-full object-cover transition-all duration-500 ${
            isSignUp ? 'scale-100 opacity-100' : 'scale-105 opacity-0'
          }`}
        />
      </div>
    );
  }

  return (
    <div className="relative flex h-full w-full flex-col items-center justify-center overflow-hidden rounded-[20px] bg-gradient-to-br from-[#F3EFFC] via-[#FAF6F2] to-[#EEF8F5] p-6 select-none">
      <div
        className={`pointer-events-none absolute h-60 w-60 rounded-full blur-3xl transition-all duration-700 ${
          isSignUp
            ? 'translate-x-10 -translate-y-8 bg-[#BCEAD5]/60'
            : '-translate-x-10 translate-y-6 bg-[#D8CCFA]/65'
        }`}
      />
      <div
        className={`pointer-events-none absolute h-44 w-44 rounded-full blur-3xl transition-all duration-700 ${
          isSignUp
            ? '-translate-x-14 translate-y-12 bg-[#FFD6BA]/55'
            : 'translate-x-14 -translate-y-10 bg-[#FDEAB8]/55'
        }`}
      />

      <div className="auth-float relative z-10 flex min-h-0 w-full max-w-[300px] flex-1 items-center justify-center">
        {useCustomImages ? (
          <div className="relative h-full max-h-[260px] w-full">
            <img
              src={CUSTOM_IMAGES.login}
              alt="Login illustration"
              className={`absolute inset-0 h-full w-full object-contain transition-all duration-500 ${
                isSignUp ? 'scale-95 opacity-0' : 'scale-100 opacity-100'
              }`}
            />
            <img
              src={CUSTOM_IMAGES.signup}
              alt="Sign up illustration"
              className={`absolute inset-0 h-full w-full object-contain transition-all duration-500 ${
                isSignUp ? 'scale-100 opacity-100' : 'scale-95 opacity-0'
              }`}
            />
          </div>
        ) : (
          <svg
            viewBox="0 0 400 340"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            className="h-full max-h-[250px] w-auto max-w-full"
            role="img"
            aria-label={
              isSignUp
                ? 'Pastel geometric characters welcoming a new user'
                : 'Pastel geometric characters welcoming you back'
            }
          >
            <ellipse cx="200" cy="296" rx="148" ry="10" fill="#D9D5E8" opacity="0.45" />

            <g
              style={{
                opacity: isSignUp ? 1 : 0,
                transform: isSignUp
                  ? 'translateY(0px) scale(1)'
                  : 'translateY(14px) scale(0.7)',
                transformOrigin: '200px 70px',
                transition: 'all 550ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <path d="M92 78L95 66L98 78L110 81L98 84L95 96L92 84L80 81L92 78Z" fill="#7DD3C0" />
              <circle cx="318" cy="96" r="6.5" fill="#B5A4F4" />
              <circle cx="294" cy="68" r="4.5" fill="#FFB88C" />
            </g>

            <g
              style={{
                transform: isSignUp
                  ? 'translate(-22px, -10px) rotate(-4deg)'
                  : 'translate(0px, 0px) rotate(0deg)',
                transformOrigin: '165px 290px',
                transition: 'transform 600ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <rect x="115" y="74" width="102" height="216" rx="10" fill="#B8A9F5" />
              {hideEyes ? (
                <>
                  <path d="M158 98C161 102 166 102 169 98" stroke="#363952" strokeWidth="2.8" strokeLinecap="round" />
                  <path d="M188 98C191 102 196 102 199 98" stroke="#363952" strokeWidth="2.8" strokeLinecap="round" />
                </>
              ) : (
                <>
                  <circle cx="164" cy="96" r="5" fill="#FFFFFF" />
                  <circle cx={isSignUp ? '165.5' : '165'} cy="96" r="2.2" fill="#363952" />
                  <circle cx="194" cy="96" r="5" fill="#FFFFFF" />
                  <circle cx={isSignUp ? '195.5' : '195'} cy="96" r="2.2" fill="#363952" />
                </>
              )}
              {isSignUp ? (
                <path d="M172 114C176 121 184 121 188 114" stroke="#363952" strokeWidth="3.4" strokeLinecap="round" />
              ) : (
                <rect x="176" y="102" width="5.5" height="19" rx="2.75" fill="#363952" />
              )}
            </g>

            <g
              style={{
                transform: isSignUp
                  ? 'translate(22px, -16px) rotate(3deg)'
                  : 'translate(0px, 0px) rotate(0deg)',
                transformOrigin: '225px 290px',
                transition: 'transform 600ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <rect x="196" y="140" width="64" height="150" rx="10" fill="#636B8B" />
              {hideEyes ? (
                <>
                  <line x1="216" y1="166" x2="226" y2="166" stroke="#FFFFFF" strokeWidth="2.8" strokeLinecap="round" />
                  <line x1="238" y1="166" x2="248" y2="166" stroke="#FFFFFF" strokeWidth="2.8" strokeLinecap="round" />
                </>
              ) : (
                <>
                  <circle cx="222" cy="166" r="5.8" fill="#FFFFFF" />
                  <circle cx="224" cy="166" r="2.6" fill="#2F3349" />
                  <circle cx="243" cy="166" r="5.8" fill="#FFFFFF" />
                  <circle cx="245" cy="166" r="2.6" fill="#2F3349" />
                </>
              )}
            </g>

            <g
              style={{
                opacity: isSignUp ? 1 : 0,
                transform: isSignUp
                  ? 'translate(0px, 0px) scale(1)'
                  : 'translate(0px, 50px) scale(0.6)',
                transformOrigin: '200px 260px',
                transition: 'all 550ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <path d="M170 290V232C170 215.431 183.431 202 200 202C216.569 202 230 215.431 230 232V290H170Z" fill="#9CE0CF" />
              <circle cx="191" cy="232" r="2.8" fill="#2F3349" />
              <circle cx="209" cy="232" r="2.8" fill="#2F3349" />
              <path d="M194 242C197 246 203 246 206 242" stroke="#2F3349" strokeWidth="2.5" strokeLinecap="round" />
            </g>

            <g
              style={{
                transform: isSignUp ? 'translate(-20px, 0px)' : 'translate(0px, 0px)',
                transition: 'transform 600ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <path d="M52 290C52 235.876 95.876 192 150 192C204.124 192 248 235.876 248 290H52Z" fill="#FFBFA0" />
              {hideEyes ? (
                <>
                  <path d="M126 250C129 246 134 246 137 250" stroke="#363952" strokeWidth="2.8" strokeLinecap="round" />
                  <path d="M168 250C171 246 176 246 179 250" stroke="#363952" strokeWidth="2.8" strokeLinecap="round" />
                </>
              ) : (
                <>
                  <circle cx="132" cy="249" r="4.2" fill="#363952" />
                  <circle cx="174" cy="249" r="4.2" fill="#363952" />
                </>
              )}
              <path
                d={isSignUp ? 'M142 256C145 270 161 270 164 256H142Z' : 'M144 258C146 268 160 268 162 258H144Z'}
                fill="#363952"
              />
            </g>

            <g
              style={{
                transform: isSignUp
                  ? 'translate(16px, -6px) rotate(4deg)'
                  : 'translate(0px, 0px) rotate(0deg)',
                transformOrigin: '295px 290px',
                transition: 'transform 600ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <path d="M248 290V212C248 188.804 266.804 170 290 170C313.196 170 332 188.804 332 212V290H248Z" fill="#FBE38E" />
              {hideEyes ? (
                <line x1="276" y1="202" x2="288" y2="202" stroke="#363952" strokeWidth="2.8" strokeLinecap="round" />
              ) : (
                <circle cx="282" cy="202" r="3.4" fill="#363952" />
              )}
              <rect x="294" y={isSignUp ? '212' : '216'} width="50" height="4.2" rx="2.1" fill="#363952" />
            </g>
          </svg>
        )}
      </div>

      <div className="relative z-10 mt-3 shrink-0 max-w-xs text-center">
        <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#7A7E99]">
          Project V · Unified AI Workspace
        </p>
        <p className="mt-1 text-xs leading-relaxed text-[#5C607A] transition-opacity duration-300">
          {isSignUp
            ? 'One calm workspace for your models, vector vault, and daily token guardrails.'
            : 'Route smarter across models without tab fatigue or surprise spend.'}
        </p>
      </div>
    </div>
  );
}
