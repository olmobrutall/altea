import { field } from "@altea/altea/data/reflection";
import { Entity } from "@altea/altea/data/entity";
import { entity, translatable } from "@altea/altea/data/decorators";
import { stringLengthValidator } from "@altea/altea/data/validators";

// The translations suite's own fixture: one entity with a @translatable field and a plain one.
@entity("Main", "Master")
export class ColorEntity extends Entity {
    @stringLengthValidator({ max: 100 })
    @translatable
    name: string;

    @stringLengthValidator({ max: 10 })
    code: string;

    toString(): string {
        return this.name;
    }
}
