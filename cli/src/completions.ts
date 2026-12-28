/**
 * Shell completion generators for bash, zsh, and fish.
 */

export type CompletionShell = "bash" | "zsh" | "fish";

const COMMANDS = [
  "login",
  "logout",
  "whoami",
  "analyze",
  "upload",
  "report",
  "findings",
  "digest",
  "flights",
  "ls",
  "status",
  "rename",
  "delete",
  "open",
  "share",
  "topics",
  "topic",
  "plots",
  "params",
  "tuning",
  "vehicles",
  "vehicle",
  "fleet",
  "companion",
  "watch",
  "demo",
  "timeline",
  "phases",
  "events",
  "query",
  "compare",
  "verify",
  "completion",
  "help",
];

const GLOBAL_FLAGS = [
  "--api-key",
  "--api-url",
  "--app-url",
  "--no-color",
  "--json",
  "--help",
  "--version",
];

const REPORT_FLAGS = [
  "--severity",
  "-s",
  "--min-severity",
  "--aspect",
  "--subsystem",
  "--section",
  "--summary",
  "--compact",
  "--full",
  "--verbose",
  "--all",
  "--limit",
  "--observations",
  "--evidence",
  "--md",
  "--markdown",
  "--format",
  "--json",
  "--out",
  "-o",
  "--fail-on",
];

export function generateCompletionScript(shell: CompletionShell): string {
  if (shell === "bash") {
    return `# bash completion for fa / flightassistant
_flightassistant_complete() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${COMMANDS.join(" ")}" -- "\${cur}") )
    return 0
  fi

  case "\${prev}" in
    --severity|-s)
      COMPREPLY=( $(compgen -W "critical high medium low info all high+ medium+ low+" -- "\${cur}") )
      return 0
      ;;
    --min-severity|--fail-on)
      COMPREPLY=( $(compgen -W "critical high medium low info none" -- "\${cur}") )
      return 0
      ;;
    --format)
      COMPREPLY=( $(compgen -W "human json markdown ci slack discord" -- "\${cur}") )
      return 0
      ;;
    --section)
      COMPREPLY=( $(compgen -W "summary findings boundary actions coverage observations limitations" -- "\${cur}") )
      return 0
      ;;
  esac

  case "\${cmd}" in
    analyze|upload)
      if [[ "\${cur}" == -* ]]; then
        COMPREPLY=( $(compgen -W "${REPORT_FLAGS.join(" ")} --fail-if --ignore --waivers-file --fail-on-not-evaluated --require-checks --eval-out --sarif --vehicle --companion --compare-with --baseline-file --promote-baseline --label --filename --no-wait --timeout --open --share --expires --quiet --recursive" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -f -X '!*.ulg' -- "\${cur}") $(compgen -d -- "\${cur}") )
      fi
      return 0
      ;;
    report|findings)
      COMPREPLY=( $(compgen -W "${REPORT_FLAGS.join(" ")} ${GLOBAL_FLAGS.join(" ")}" -- "\${cur}") )
      return 0
      ;;
    events)
      COMPREPLY=( $(compgen -W "--level --no-flags --start --end --limit --all --json --out" -- "\${cur}") )
      return 0
      ;;
    query)
      COMPREPLY=( $(compgen -W "--max-rows --csv --json --out" -- "\${cur}") )
      return 0
      ;;
    compare)
      COMPREPLY=( $(compgen -W "--include-calibration --all --fail-on --md --json --out" -- "\${cur}") )
      return 0
      ;;
    verify)
      COMPREPLY=( $(compgen -W "--verdict-flight --verdict-id --vehicle --label --timeout --md --json --out --eval-out --quiet" -- "\${cur}") )
      return 0
      ;;
    params)
      COMPREPLY=( $(compgen -W "--search --limit --json --out" -- "\${cur}") )
      return 0
      ;;
    plots)
      COMPREPLY=( $(compgen -W "--list-recipes --recipe --topic --fields --title --out --out-dir --md --json" -- "\${cur}") )
      return 0
      ;;
    fleet)
      COMPREPLY=( $(compgen -W "--fail-on --format --min-level --webhook --webhook-secret --notify-on --md --json --out" -- "\${cur}") )
      return 0
      ;;
    companion)
      if [[ \${COMP_CWORD} -eq 2 ]]; then
        COMPREPLY=( $(compgen -W "prepare attach" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -W "--inspect --topics --out --json" -- "\${cur}") $(compgen -f -- "\${cur}") )
      fi
      return 0
      ;;
    watch)
      if [[ "\${cur}" == -* ]]; then
        COMPREPLY=( $(compgen -W "--interval --recursive --skip-existing --label --fail-on --once --no-wait --timeout" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -d -- "\${cur}") )
      fi
      return 0
      ;;
    completion)
      COMPREPLY=( $(compgen -W "bash zsh fish" -- "\${cur}") )
      return 0
      ;;
    *)
      COMPREPLY=( $(compgen -W "${GLOBAL_FLAGS.join(" ")}" -- "\${cur}") )
      return 0
      ;;
  esac
}
complete -F _flightassistant_complete fa
complete -F _flightassistant_complete flightassistant
`;
  }

  if (shell === "zsh") {
    return `#compdef fa flightassistant
# zsh completion for fa / flightassistant

_flightassistant() {
  local -a commands
  commands=(
    'login:Authenticate with FlightAssistant'
    'logout:Remove saved credentials'
    'whoami:Show current account and API config'
    'analyze:Upload/import a .ulg log and run analysis'
    'upload:Alias for analyze'
    'report:Inspect a flight report with filters'
    'findings:Show filtered findings only'
    'digest:Generate a post-flight triage digest'
    'flights:List your flights'
    'ls:Alias for flights'
    'status:Check or watch flight processing status'
    'rename:Rename a flight label'
    'delete:Delete a flight'
    'open:Open flight in the web dashboard'
    'share:Create, list, or revoke public links'
    'topics:List logged ULog topics'
    'topic:Fetch downsampled topic telemetry'
    'plots:List recipes or render PNG plots'
    'params:Run PX4 parameter intelligence check'
    'tuning:Get PID and notch tuning advice'
    'vehicles:List vehicles'
    'vehicle:Inspect a vehicle, --health, or --trends'
    'fleet:Show fleet health overview'
    'companion:Prepare or attach slim companion telemetry'
    'watch:Upload new logs as they appear in a folder'
    'demo:Analyze a sample PX4 crash flight'
    'timeline:Show the failure timeline of a flight'
    'phases:Show flight phases and mode changes'
    'events:Decode PX4 events, console messages, and flag changes'
    'query:Run a read-only SQL query on flight telemetry'
    'compare:Compare two flights (findings, metrics, parameters)'
    'verify:Verify whether a flight fixes a recorded verdict'
    'completion:Print shell completion script'
    'help:Show help'
  )

  if (( CURRENT == 2 )); then
    _describe -t commands 'flightassistant commands' commands
    return
  fi

  case "$words[2]" in
    analyze|upload)
      _arguments \
        '*:ULog file:_files -g "*.ulg"' \
        '--label[Flight label]:label:' \
        '--no-wait[Return flight ID immediately]' \
        '--timeout[Wait timeout in seconds]:seconds:' \
        '--open[Open web dashboard when ready]' \
        '--share[Create a public share link]' \
        '--expires[Share expiry in days or never]:days:' \
        '-s[Filter severity]:severity:(critical high medium low info all high+ medium+ low+)' \
        '--severity[Filter severity]:severity:(critical high medium low info all high+ medium+ low+)' \
        '--min-severity[Minimum severity]:level:(critical high medium low info)' \
        '--aspect[Filter subsystem aspect]:aspect:' \
        '--section[Filter sections]:section:' \
        '--summary[Compact report output]' \
        '--full[Full detailed report output]' \
        '--all[Show all findings]' \
        '--limit[Cap displayed findings]:count:' \
        '--md[Markdown output]' \
        '--json[JSON output]' \
        '-o[Write output to file]:file:_files' \
        '--out[Write output to file]:file:_files' \
        '--fail-on[Exit 3 at threshold]:level:(critical high medium low none)' \
        '--sarif[Write SARIF 2.1.0 report]:file:_files'
      ;;
    report|findings)
      _arguments \
        '-s[Filter severity]:severity:(critical high medium low info all high+ medium+ low+)' \
        '--severity[Filter severity]:severity:(critical high medium low info all high+ medium+ low+)' \
        '--min-severity[Minimum severity]:level:(critical high medium low info)' \
        '--aspect[Filter subsystem aspect]:aspect:' \
        '--section[Filter sections]:section:' \
        '--summary[Compact report output]' \
        '--full[Full detailed report output]' \
        '--all[Show all findings]' \
        '--limit[Cap displayed findings]:count:' \
        '--observations[Include info observations]' \
        '--evidence[Include supporting evidence]' \
        '--md[Markdown output]' \
        '--json[JSON output]' \
        '-o[Write output to file]:file:_files' \
        '--out[Write output to file]:file:_files' \
        '--fail-on[Exit 3 at threshold]:level:(critical high medium low none)'
      ;;
    completion)
      _values 'shell' bash zsh fish
      ;;
    *)
      _arguments '--json[JSON output]' '--help[Show help]'
      ;;
  esac
}

compdef _flightassistant fa flightassistant
`;
  }

  return `# fish completion for fa / flightassistant
for bin in fa flightassistant
  complete -c $bin -f
  complete -c $bin -n "__fish_use_subcommand" -a "login" -d "Authenticate with FlightAssistant"
  complete -c $bin -n "__fish_use_subcommand" -a "logout" -d "Remove saved credentials"
  complete -c $bin -n "__fish_use_subcommand" -a "whoami" -d "Show current account"
  complete -c $bin -n "__fish_use_subcommand" -a "analyze" -d "Upload and analyze a .ulg file"
  complete -c $bin -n "__fish_use_subcommand" -a "upload" -d "Alias for analyze"
  complete -c $bin -n "__fish_use_subcommand" -a "report" -d "Inspect a flight report"
  complete -c $bin -n "__fish_use_subcommand" -a "findings" -d "Show ranked findings only"
  complete -c $bin -n "__fish_use_subcommand" -a "digest" -d "Generate triage digest"
  complete -c $bin -n "__fish_use_subcommand" -a "flights" -d "List flights"
  complete -c $bin -n "__fish_use_subcommand" -a "ls" -d "Alias for flights"
  complete -c $bin -n "__fish_use_subcommand" -a "status" -d "Check or watch flight status"
  complete -c $bin -n "__fish_use_subcommand" -a "rename" -d "Rename flight label"
  complete -c $bin -n "__fish_use_subcommand" -a "delete" -d "Delete a flight"
  complete -c $bin -n "__fish_use_subcommand" -a "open" -d "Open flight in browser"
  complete -c $bin -n "__fish_use_subcommand" -a "share" -d "Create, list, or revoke public links"
  complete -c $bin -n "__fish_use_subcommand" -a "topics" -d "List logged ULog topics"
  complete -c $bin -n "__fish_use_subcommand" -a "topic" -d "Fetch downsampled topic rows"
  complete -c $bin -n "__fish_use_subcommand" -a "plots" -d "List recipes or render plots"
  complete -c $bin -n "__fish_use_subcommand" -a "params" -d "Parameter intelligence check"
  complete -c $bin -n "__fish_use_subcommand" -a "tuning" -d "PID & notch tuning advisor"
  complete -c $bin -n "__fish_use_subcommand" -a "vehicles" -d "List vehicles"
  complete -c $bin -n "__fish_use_subcommand" -a "vehicle" -d "Inspect a vehicle"
  complete -c $bin -n "__fish_use_subcommand" -a "fleet" -d "Fleet health overview"
  complete -c $bin -n "__fish_use_subcommand" -a "companion" -d "Prepare or attach slim companion telemetry"
  complete -c $bin -n "__fish_use_subcommand" -a "watch" -d "Upload new logs from a folder"
  complete -c $bin -n "__fish_use_subcommand" -a "demo" -d "Analyze a sample crash flight"
  complete -c $bin -n "__fish_use_subcommand" -a "timeline" -d "Failure timeline"
  complete -c $bin -n "__fish_use_subcommand" -a "phases" -d "Flight phases"
  complete -c $bin -n "__fish_use_subcommand" -a "events" -d "PX4 events and flag changes"
  complete -c $bin -n "__fish_use_subcommand" -a "query" -d "SQL query on telemetry"
  complete -c $bin -n "__fish_use_subcommand" -a "verify" -d "Verify a fix against a recorded verdict"
  complete -c $bin -n "__fish_use_subcommand" -a "compare" -d "Compare two flights"
  complete -c $bin -n "__fish_use_subcommand" -a "completion" -d "Print shell completions"

  complete -c $bin -n "__fish_seen_subcommand_from analyze upload" -F
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload report findings" -s s -l severity -xa "critical high medium low info all high+ medium+ low+"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload report findings" -l min-severity -xa "critical high medium low info"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload report findings" -l fail-on -xa "critical high medium low none"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload report findings" -l summary -d "Compact summary"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload report findings" -l full -d "Full detailed report"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload report findings" -l md -d "Markdown output"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload report findings" -l json -d "JSON output"
  complete -c $bin -n "__fish_seen_subcommand_from events" -l level -xa "debug info warning error"
  complete -c $bin -n "__fish_seen_subcommand_from events" -l no-flags -d "Hide flag changes"
  complete -c $bin -n "__fish_seen_subcommand_from query" -l max-rows -x -d "Max rows (<= 5000)"
  complete -c $bin -n "__fish_seen_subcommand_from compare" -l include-calibration -d "Include calibration params"
  complete -c $bin -n "__fish_seen_subcommand_from compare" -l fail-on -xa "critical high medium low none"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload" -s r -l recursive -d "Include subfolders"
  complete -c $bin -n "__fish_seen_subcommand_from analyze upload" -l sarif -r -d "Write SARIF 2.1.0 report"
  complete -c $bin -n "__fish_seen_subcommand_from completion" -xa "bash zsh fish"
end
`;
}
