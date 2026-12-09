const paths = {
    arrowRight: "M5 12h14m-6-6 6 6-6 6",
    arrowLeft: "M19 12H5m6-6-6 6 6 6",
    chevronRight: "m9 5 7 7-7 7",
    close: "m6 6 12 12M6 18 18 6",
    check: "m5 12 4 4L19 6",
    download: "M12 3v12m-5-5 5 5 5-5M5 16v5h14v-5",
    lock: "M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4",
    unlock: "M6 11h12v10H6zM8 11V7a4 4 0 0 1 7.7-1.5"
} as const;

export function UiIcon({ name }: { name: keyof typeof paths; }) {
    return (
        <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
            style={{ flexShrink: 0, verticalAlign: "middle" }}
        >
            <path d={paths[name]} />
        </svg>
    );
}
