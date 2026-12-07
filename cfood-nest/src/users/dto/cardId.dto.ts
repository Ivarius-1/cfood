import { isNotEmpty, IsNotEmpty, IsString } from "class-validator"

export class userDto {
    @IsNotEmpty()
    @IsString()
    cardNumber: string
}

export class createUserDTO {
    @IsNotEmpty()
    @IsString()
    name: string
}