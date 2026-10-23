import { avatarColour, initial } from "../format";

/** Square initial tile. Groups get a corner mark so they read differently from people. */
export function Avatar({ name, size = 36, group = false }: { name: string; size?: number; group?: boolean }) {
  return (
    <span
      className={`avatar${group ? " is-group" : ""}`}
      style={{ width: size, height: size, background: avatarColour(name), fontSize: size * 0.42 }}
      aria-hidden="true"
    >
      {initial(name)}
    </span>
  );
}
