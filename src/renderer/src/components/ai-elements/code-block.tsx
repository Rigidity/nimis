"use client";

import { Button } from "@/components/ui/button";
import { useAppearance } from "@/appearance";
import { type CodeColors, codeColors } from "@/codeColors";
import { cn } from "@/lib/utils";
import { CheckIcon, CopyIcon } from "lucide-react";
import {
  type ComponentProps,
  createContext,
  type HTMLAttributes,
  useContext,
  useEffect,
  useState,
} from "react";
import { type BundledLanguage, codeToHtml, type ShikiTransformer } from "shiki";

type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: BundledLanguage;
  showLineNumbers?: boolean;
  /** nimis: no height limit, for a block that sits in a scrolling panel of its own (a file's diff). */
  unbounded?: boolean;
};

type CodeBlockContextType = {
  code: string;
};

const CodeBlockContext = createContext<CodeBlockContextType>({
  code: "",
});

const lineNumberTransformer: ShikiTransformer = {
  name: "line-numbers",
  line(node, line) {
    node.children.unshift({
      type: "element",
      tagName: "span",
      properties: {
        className: [
          "inline-block",
          "min-w-10",
          "mr-4",
          "text-right",
          "select-none",
          "text-muted-foreground",
        ],
      },
      children: [{ type: "text", value: String(line) }],
    });
  },
};

export async function highlightCode(
  code: string,
  language: BundledLanguage,
  showLineNumbers = false,
  // nimis: a custom theme's colors, for the one of the two it's shown in.
  colors?: CodeColors
) {
  const transformers: ShikiTransformer[] = showLineNumbers
    ? [lineNumberTransformer]
    : [];

  return await Promise.all([
    codeToHtml(code, {
      lang: language,
      theme: "one-light",
      ...(colors?.theme === "one-light" && colors),
      transformers,
    }),
    codeToHtml(code, {
      lang: language,
      theme: "one-dark-pro",
      ...(colors?.theme === "one-dark-pro" && colors),
      transformers,
    }),
  ]);
}

// nimis: compact, wrapped and (unless unbounded) height-limited, since tool output can be long.
const highlighted =
  "overflow-auto [&>pre]:m-0 [&>pre]:bg-background! [&>pre]:p-3 [&>pre]:text-foreground! [&>pre]:text-xs [&>pre]:whitespace-pre-wrap [&>pre]:break-words [&_code]:font-mono [&_code]:text-xs";

export const CodeBlock = ({
  code,
  language,
  showLineNumbers = false,
  unbounded = false,
  className,
  children,
  ...props
}: CodeBlockProps) => {
  const height = unbounded ? "" : "max-h-80";
  const [html, setHtml] = useState<string>("");
  const [darkHtml, setDarkHtml] = useState<string>("");
  const appearance = useAppearance();
  // Both built-ins are highlighted at once, so changing between them needs nothing new.
  const colors = appearance.derived ? codeColors(appearance) : undefined;

  useEffect(() => {
    // Only the last one asked for counts: another code or theme may have come while this was worked out.
    let live = true;
    highlightCode(code, language, showLineNumbers, colors).then(([light, dark]) => {
      if (!live) return;
      setHtml(light);
      setDarkHtml(dark);
    });
    return () => {
      live = false;
    };
  }, [code, language, showLineNumbers, colors]);

  return (
    <CodeBlockContext.Provider value={{ code }}>
      <div
        className={cn(
          "group relative w-full overflow-hidden rounded-md border bg-background text-foreground",
          className
        )}
        {...props}
      >
        <div className="relative">
          {/* Plain text until shiki has highlighted it, so the block never flashes empty. */}
          {!html && <pre className={cn(height, "overflow-auto p-3 font-mono text-xs whitespace-pre-wrap break-words")}>{code}</pre>}
          <div
            className={cn(highlighted, height, "dark:hidden")}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: "this is needed."
            dangerouslySetInnerHTML={{ __html: html }}
          />
          <div
            className={cn(highlighted, height, "hidden dark:block")}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: "this is needed."
            dangerouslySetInnerHTML={{ __html: darkHtml }}
          />
          {children && (
            <div className="absolute top-2 right-2 flex items-center gap-2">
              {children}
            </div>
          )}
        </div>
      </div>
    </CodeBlockContext.Provider>
  );
};

export type CodeBlockCopyButtonProps = ComponentProps<typeof Button> & {
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export const CodeBlockCopyButton = ({
  onCopy,
  onError,
  timeout = 2000,
  children,
  className,
  ...props
}: CodeBlockCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false);
  const { code } = useContext(CodeBlockContext);

  const copyToClipboard = async () => {
    if (typeof window === "undefined" || !navigator?.clipboard?.writeText) {
      onError?.(new Error("Clipboard API not available"));
      return;
    }

    try {
      await navigator.clipboard.writeText(code);
      setIsCopied(true);
      onCopy?.();
      setTimeout(() => setIsCopied(false), timeout);
    } catch (error) {
      onError?.(error as Error);
    }
  };

  const Icon = isCopied ? CheckIcon : CopyIcon;

  return (
    <Button
      className={cn("shrink-0", className)}
      onClick={copyToClipboard}
      size="icon"
      variant="ghost"
      {...props}
    >
      {children ?? <Icon size={14} />}
    </Button>
  );
};
