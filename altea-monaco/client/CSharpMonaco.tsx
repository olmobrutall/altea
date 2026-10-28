import * as React from "react";
import { MonacoComponent } from "./MonacoComponent";

// The C# flavour — for the C# twin of an eval a Signum application keeps in a database it shares with an
// altea one (EvalEmbedded.scriptCS). Monaco's C# support is a TOKENIZER only: nothing here compiles or
// checks the script, which is the honest position — only the Signum application can.

export interface CSharpMonacoProps {
    script: string;
    onChange?: (script: string) => void;
    isReadOnly?: boolean;
    height?: number | string;
}

export default function CSharpMonaco(p: CSharpMonacoProps): React.JSX.Element {
    return (
        <MonacoComponent language="csharp"
            value={p.script}
            readOnly={p.isReadOnly}
            height={p.height ?? "14em"}
            onChange={p.onChange} />
    );
}
