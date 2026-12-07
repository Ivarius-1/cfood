import { Injectable } from '@nestjs/common';
import { FirebirdService } from '../database/firebird/firebird.service.js';
import { userDto } from './dto/cardId.dto.js';
import { UserResponse } from './interface/response.interface.js';

@Injectable()
export class UsersService {
    constructor(private readonly firebird: FirebirdService) {}

    async findOne(dto: userDto): Promise<UserResponse | null>{

        const normalizedCardId = dto.cardNumber.replace(/^0+/, '')

        const users = await this.firebird.query<{
            tabnum: string
            fio: string
        }>(
            `
            SELECT FIRST 1
                u.TABNUM,
                u.FIO
            FROM FB_KEY k
            INNER JOIN FB_USR u ON u.ID = k.GUID
            WHERE k.ID = ?
                AND u.TABNUM IS NOT NULL
                `,
                [normalizedCardId]
        )
        return users[0] ?? null
    }
}