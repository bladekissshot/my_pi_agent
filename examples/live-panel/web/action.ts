export default function handle({ action, config }: { action: string; config: { greeting: string } }) {
  if (action !== "greet") throw new Error("Unknown action");
  return `${config.greeting} from the live plugin`;
}
