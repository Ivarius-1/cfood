import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { FirebirdService } from '../database/firebird/firebird.service.js';
import { userDto } from '../users/dto/cardId.dto.js';
import { UsersService } from '../users/users.service.js';

interface FoodPeriod {
  num: number;
  per: string;
  start_hour: number;
  start_minute: number;
  end_hour: number;
  end_minute: number;
}

@Injectable()
export class FoodService {
    constructor(
        private readonly firebird: FirebirdService,
        private readonly users: UsersService,
    ) {}

    private readonly processingCards = new Set<string>()
    private readonly lastSuccess = new Map<string, number>()
    private readonly cooldownMs = 5000

    private timeToMinutes(value: string): number {
        const match = String(value).trim().match(
            /^(\d{1,2}):(\d{2})(?::\d{2})?$/
        )

        if(!match) {
            throw new HttpException('Сервис недоступен', HttpStatus.SERVICE_UNAVAILABLE)
        }

        const hours = Number(match[1])
        const minutes = Number(match[2])

        if(hours > 23 || minutes > 59) {
            throw new HttpException('Сервис недоступен', HttpStatus.SERVICE_UNAVAILABLE)
        }

        return hours * 60 + minutes
    }

    async getServiceStatus(now = new Date()) {
    const periods = await this.firebird.query<FoodPeriod>(
        `
        SELECT
        NUM AS "num",
        PER AS "per",

        EXTRACT(HOUR FROM ONTIME) AS "start_hour",
        EXTRACT(MINUTE FROM ONTIME) AS "start_minute",

        EXTRACT(HOUR FROM OFFTIME) AS "end_hour",
        EXTRACT(MINUTE FROM OFFTIME) AS "end_minute"

        FROM FB_FOOD_P
        ORDER BY NUM
        `,
        [],
    );

    if (!periods.length) {
        throw new HttpException(
        'Расписание питания не настроено',
        HttpStatus.SERVICE_UNAVAILABLE,
        );
    }

    const currentTime =
        now.getHours() * 60 + now.getMinutes();

    const activePeriod = periods.find((period) => {
        const start =
        period.start_hour * 60 + period.start_minute;

        const end =
        period.end_hour * 60 + period.end_minute;

        return (
        Number(period.num) !== 0 &&
        currentTime >= start &&
        currentTime <= end
        );
    });

    if (!activePeriod) {
        return {
        isOpen: false,
        period: null,
        };
    }

    const formatTime = (hours: number, minutes: number) =>
        `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;

    return {
        isOpen: true,
        period: {
        name: activePeriod.per.trim(),
        from: formatTime(
            activePeriod.start_hour,
            activePeriod.start_minute,
        ),
        to: formatTime(
            activePeriod.end_hour,
            activePeriod.end_minute,
        ),
        },
    };
    }

    private async registerFoodInternal(dto: userDto) {
        const user = await this.users.findOne(dto)

        if(!user){
            throw new HttpException('Сотрудник не найден', HttpStatus.NOT_FOUND)
        }

        const registedAt = new Date()

        const serviceStatus = await this.getServiceStatus(registedAt)

        if(!serviceStatus.isOpen) {
            throw new HttpException('Сейчас питание не предоставляется', HttpStatus.FORBIDDEN)
        }

        const recent = await this.firebird.query(
            `
            SELECT FIRST 1 DT
            FROM FB_FOOD
            WHERE TABNUM = ? 
                AND DT >= DATEADD(-5 SECOND TO CURRENT_TIMESTAMP)
            ORDER BY DT DESC
            `,
            [user.tabnum]
        )

        if (recent.length > 0) {
            return {
                success: false,
                duplicate: true,
                message: 'Питание уже зарегистрировано'
            }
        }

        await this.firebird.exectue(
            `INSERT INTO FB_FOOD (TABNUM, DT) VALUES (?, ?)`,
            [user.tabnum, registedAt]
        )

        return {
            success: true,
            user,
            registedAt,
            period: serviceStatus.period
        }
    }

    async registerFood(dto: userDto) {
        const card = dto.cardNumber.trim().replace(/^0+/, '')
        const now = Date.now()

        if (
            this.processingCards.has(card) ||
            now - (this.lastSuccess.get(card) ?? -Infinity) < this.cooldownMs
        ) {
            return {
                success: false,
                duplicate: true,
                message: 'Повторное счетине карты'
            }
        }

        try {
            const result = await this.registerFoodInternal(dto)

            if (result.success) {
                this.lastSuccess.set(card, Date.now())
            }

            return result
        } finally {
            this.processingCards.delete(card)
        }
    }
}
