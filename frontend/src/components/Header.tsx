export type AppPage = 'login' | 'sign';

interface HeaderProps {
  currentPage: AppPage;
  onNavigate: (page: AppPage) => void;
}

export function Header({ currentPage, onNavigate }: HeaderProps) {
  return (
    <header className="border-b border-border">
      <div className="mx-auto flex max-w-[760px] items-center justify-between px-5 py-4 sm:px-7">
        <a
          href="#/login"
          onClick={(e) => {
            e.preventDefault();
            onNavigate('login');
          }}
          className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-ink no-underline"
        >
          <img
            src={`${import.meta.env.BASE_URL}icons/icon-48.png`}
            alt=""
            width={24}
            height={24}
            className="h-6 w-6 rounded-md"
          />
          Side Impactor
        </a>
        <nav className="seg" aria-label="Page">
          <button
            type="button"
            className="seg-btn"
            data-active={currentPage === 'login'}
            onClick={() => onNavigate('login')}
          >
            Account
          </button>
          <button
            type="button"
            className="seg-btn"
            data-active={currentPage === 'sign'}
            onClick={() => onNavigate('sign')}
          >
            Sign &amp; Install
          </button>
        </nav>
      </div>
    </header>
  );
}
