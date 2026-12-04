/** The Simline mark: a SIM outline with a line out to a dot. */
export const LogoMark = ({ size = 18 }: { readonly size?: number }) => (
  <span className="brand-mark" aria-hidden>
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3h6.5L13 6.5V21H3z" />
      <path d="M8 14h11" />
      <circle cx="20.5" cy="14" r="1.6" fill="#fff" stroke="none" />
    </svg>
  </span>
)

export const Brand = () => (
  <span className="brand">
    <LogoMark />
    <span className="brand-name">Simline</span>
  </span>
)
