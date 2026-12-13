import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import {Transform, TransformFnParams} from "class-transformer";

export class CreateGroupDto {
  @MinLength(2)
  @MaxLength(100)
  @IsString()
  @Transform(({ value }: TransformFnParams) => value?.trim())
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  // the group above this one, e.g. the department a section belongs to.
  // null clears it.
  @IsOptional()
  @IsUUID()
  parentGroupId?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  userIds?: string[];
}

export enum DefaultGroup {
  EVERYONE = 'Everyone',
  DESCRIPTION = 'Group for all users in this workspace.',
}
