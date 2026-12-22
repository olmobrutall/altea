import { SkillCode, Schema as S, readInstructionFile } from "../SkillCode";

// Port of Signum.Agent's Skills/IntroductionSkill.cs — the ROOT skill: it introduces the application and
// owns `Describe`, which serves the instructions an OnDemand sub-skill leaves out of the system prompt.
//
// altea divergences:
//  - `<CurrentApplication>` came from `Assembly.GetEntryAssembly().GetName().Name.Before(".")`. Node has no
//    entry assembly, so it is `applicationName` — settable by the host (eastwind sets it in its Starter),
//    defaulting to the `npm_package_name` the process was started with.
//  - OnDemand (Signum's Lazy) defers only a skill's INSTRUCTIONS — every allowed tool is always listed — so
//    `Describe` unlocks nothing, and `ListSkillNames` is gone: the system prompt already lists every skill.
export class IntroductionSkill extends SkillCode {

    /** Signum's `<CurrentApplication>` replacement source. */
    static applicationName: string = (process.env["npm_package_name"] ?? "the application").split(".")[0]!;

    /**
     * The root of a tree served over MCP (AgentMcpServer). Its instructions (IntroductionMcp.md) tell a foreign assistant
     * what the application offers; the chatbot's (Introduction.md) tell a model to BE the application's chatbot.
     */
    static forMcp(): IntroductionSkill {
        const skill = new IntroductionSkill();
        skill.shortDescription = "Introduction to the application's MCP server";
        skill.originalInstructions = readInstructionFile("IntroductionMcp.md");
        return skill;
    }

    constructor() {
        super();

        this.shortDescription = "Introduction to the application's Chatbot";
        this.isAllowed = () => true;
        this.replacements = {
            "<CurrentApplication>": () => IntroductionSkill.applicationName,
        };

        this.registerTool({
            name: "Describe",
            description: "Gets the full instructions of a skill. Call it before the first use of a tool whose description asks for it.",
            readOnly: true,
            returnType: "string",
            parameters: S.args({ skillName: S.string() }),
            invoke: async args => {
                const skillName = String(args["skillName"]);
                const skill = this.findAllowedSkill(skillName);
                if (skill == undefined)
                    throw new Error(`Skill '${skillName}' not found`);
                return skill.getInstruction(null);
            },
        });
    }
}
