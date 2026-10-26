// Line icons drawn for this app: square caps and mitred corners to match the sharp UI.

import type { SVGProps } from "react";

function Icon({ children, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export const ChatIcon = () => (
  <Icon>
    <path d="M4 5h16v11H11l-5 4v-4H4z" />
  </Icon>
);
export const PeopleIcon = () => (
  <Icon>
    <path d="M3 19v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM17 4a3 3 0 0 1 0 6M21 19v-1a5 5 0 0 0-3-4.6" />
  </Icon>
);
export const IdIcon = () => (
  <Icon>
    <path d="M3 5h18v14H3zM7 15h4M7 11h10" />
  </Icon>
);
export const SendIcon = () => (
  <Icon>
    <path d="M4 12h15M13 6l6 6-6 6" />
  </Icon>
);
export const BackIcon = () => (
  <Icon>
    <path d="M15 5l-7 7 7 7" />
  </Icon>
);
export const CloseIcon = () => (
  <Icon>
    <path d="M6 6l12 12M18 6L6 18" />
  </Icon>
);
export const AttachIcon = () => (
  <Icon>
    <path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />
  </Icon>
);
export const DownloadIcon = () => (
  <Icon>
    <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />
  </Icon>
);
export const FlagIcon = () => (
  <Icon>
    <path d="M5 21V4M5 4h12l-2 4 2 4H5" />
  </Icon>
);
export const MicIcon = () => (
  <Icon>
    <path d="M9 3h6v10H9zM5 11v2a7 7 0 0 0 14 0v-2M12 20v2" />
  </Icon>
);
export const PlayIcon = () => (
  <Icon fill="currentColor" stroke="none">
    <path d="M7 4l13 8-13 8z" />
  </Icon>
);
export const PauseIcon = () => (
  <Icon fill="currentColor" stroke="none">
    <path d="M6 4h4v16H6zM14 4h4v16h-4z" />
  </Icon>
);
export const MoreIcon = () => (
  <Icon fill="currentColor" stroke="none">
    <path d="M4 10.5h3v3H4zM10.5 10.5h3v3h-3zM17 10.5h3v3h-3z" />
  </Icon>
);
export const PhoneIcon = () => (
  <Icon>
    <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A16 16 0 0 1 4 5a1 1 0 0 1 1-1z" />
  </Icon>
);
export const HangUpIcon = () => (
  <Icon>
    <path d="M3 14.5v-2.5c5-4 13-4 18 0v2.5l-4 1-1-3.5c-2.5-.7-5.5-.7-8 0l-1 3.5z" />
  </Icon>
);
export const MicOffIcon = () => (
  <Icon>
    <path d="M9 3h6v10H9zM5 11v2a7 7 0 0 0 14 0v-2M12 20v2M3 3l18 18" />
  </Icon>
);
export const VideoIcon = () => (
  <Icon>
    <path d="M3 6h12v12H3zM15 10l6-3v10l-6-3" />
  </Icon>
);
export const VideoOffIcon = () => (
  <Icon>
    <path d="M3 6h12v12H3zM15 10l6-3v10l-6-3M2 2l20 20" />
  </Icon>
);
export const FlipIcon = () => (
  <Icon>
    <path d="M4 8h14l-3-3M20 16H6l3 3" />
  </Icon>
);
export const MinimizeIcon = () => (
  <Icon>
    <path d="M4 14h6v6M20 10h-6V4M10 14l-7 7M14 10l7-7" />
  </Icon>
);
export const ExpandIcon = () => (
  <Icon>
    <path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />
  </Icon>
);
export const ClockIcon = () => (
  <Icon>
    <path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2" />
  </Icon>
);
export const PinIcon = () => (
  <Icon>
    <path d="M9 3h6l-1 6 4 4H6l4-4zM12 13v8" />
  </Icon>
);
export const SmileIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="9" />
    <path d="M8.5 14.5c1.8 2 5.2 2 7 0M9 9.5v.5M15 9.5v.5" />
  </Icon>
);
export const ReplyIcon = () => (
  <Icon>
    <path d="M10 8L5 12l5 4M5.5 12H14a5 5 0 0 1 5 5v1" />
  </Icon>
);
