//! Vietnamese lunar calendar (Ho Ngoc Duc algorithm, https://www.informatik.uni-leipzig.de/~duc/amlich/),
//! tz = +7. Used only by `seed-e2e` to date a synthetic giỗ inside the current lunar month; the
//! rag service vendors the same algorithm. Not used at runtime.

use std::f64::consts::PI;

const DR: f64 = PI / 180.0;

fn int(x: f64) -> f64 {
    x.floor()
}

fn jd_from_date(dd: f64, mm: f64, yy: f64) -> f64 {
    let a = int((14.0 - mm) / 12.0);
    let y = yy + 4800.0 - a;
    let m = mm + 12.0 * a - 3.0;
    let jd = dd + int((153.0 * m + 2.0) / 5.0) + 365.0 * y + int(y / 4.0) - int(y / 100.0) + int(y / 400.0) - 32045.0;
    if jd < 2299161.0 { dd + int((153.0 * m + 2.0) / 5.0) + 365.0 * y + int(y / 4.0) - 32083.0 } else { jd }
}

fn new_moon(k: f64) -> f64 {
    let t = k / 1236.85;
    let t2 = t * t;
    let t3 = t2 * t;
    let mut jd1 = 2415020.75933 + 29.53058868 * k + 0.0001178 * t2 - 0.000000155 * t3;
    jd1 += 0.00033 * ((166.56 + 132.87 * t - 0.009173 * t2) * DR).sin();
    let m = 359.2242 + 29.10535608 * k - 0.0000333 * t2 - 0.00000347 * t3;
    let mpr = 306.0253 + 385.81691806 * k + 0.0107306 * t2 + 0.00001236 * t3;
    let f = 21.2964 + 390.67050646 * k - 0.0016528 * t2 - 0.00000239 * t3;
    let mut c1 = (0.1734 - 0.000393 * t) * (m * DR).sin() + 0.0021 * (2.0 * DR * m).sin();
    c1 = c1 - 0.4068 * (mpr * DR).sin() + 0.0161 * (DR * 2.0 * mpr).sin();
    c1 -= 0.0004 * (DR * 3.0 * mpr).sin();
    c1 = c1 + 0.0104 * (DR * 2.0 * f).sin() - 0.0051 * (DR * (m + mpr)).sin();
    c1 = c1 - 0.0074 * (DR * (m - mpr)).sin() + 0.0004 * (DR * (2.0 * f + m)).sin();
    c1 = c1 - 0.0004 * (DR * (2.0 * f - m)).sin() - 0.0006 * (DR * (2.0 * f + mpr)).sin();
    c1 = c1 + 0.001 * (DR * (2.0 * f - mpr)).sin() + 0.0005 * (DR * (2.0 * mpr + m)).sin();
    let deltat =
        if t < -11.0 { 0.001 + 0.000839 * t + 0.0002261 * t2 - 0.00000845 * t3 - 0.000000081 * t * t3 } else { -0.000278 + 0.000265 * t + 0.000262 * t2 };
    jd1 + c1 - deltat
}

fn new_moon_day(k: f64, tz: f64) -> f64 {
    int(new_moon(k) + 0.5 + tz / 24.0)
}

fn sun_longitude(jdn: f64) -> f64 {
    let t = (jdn - 2451545.0) / 36525.0;
    let t2 = t * t;
    let m = 357.5291 + 35999.0503 * t - 0.0001559 * t2 - 0.00000048 * t * t2;
    let l0 = 280.46645 + 36000.76983 * t + 0.0003032 * t2;
    let mut dl = (1.9146 - 0.004817 * t - 0.000014 * t2) * (DR * m).sin();
    dl += (0.019993 - 0.000101 * t) * (DR * 2.0 * m).sin() + 0.00029 * (DR * 3.0 * m).sin();
    let l = (l0 + dl) * DR;
    l - PI * 2.0 * int(l / (PI * 2.0))
}

fn sun_longitude_sector(day_number: f64, tz: f64) -> f64 {
    int(sun_longitude(day_number - 0.5 - tz / 24.0) / PI * 6.0)
}

fn lunar_month_11(yy: f64, tz: f64) -> f64 {
    let off = jd_from_date(31.0, 12.0, yy) - 2415021.0;
    let k = int(off / 29.530588853);
    let nm = new_moon_day(k, tz);
    if sun_longitude_sector(nm, tz) >= 9.0 { new_moon_day(k - 1.0, tz) } else { nm }
}

fn leap_month_offset(a11: f64, tz: f64) -> f64 {
    let k = int((a11 - 2415021.076998695) / 29.530588853 + 0.5);
    let mut i = 1.0;
    let mut arc = sun_longitude_sector(new_moon_day(k + i, tz), tz);
    loop {
        let last = arc;
        i += 1.0;
        arc = sun_longitude_sector(new_moon_day(k + i, tz), tz);
        if arc == last || i >= 14.0 {
            return i - 1.0;
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct LunarDate {
    pub day: i32,
    pub month: i32,
    pub year: i32,
    pub leap: bool,
}

pub fn solar_to_lunar(dd: i32, mm: i32, yy: i32) -> LunarDate {
    let tz = 7.0;
    let yy = yy as f64;
    let day_number = jd_from_date(dd as f64, mm as f64, yy);
    let k = int((day_number - 2415021.076998695) / 29.530588853);
    let mut month_start = new_moon_day(k + 1.0, tz);
    if month_start > day_number {
        month_start = new_moon_day(k, tz);
    }
    let mut a11 = lunar_month_11(yy, tz);
    let mut b11 = a11;
    let mut year;
    if a11 >= month_start {
        year = yy;
        a11 = lunar_month_11(yy - 1.0, tz);
    } else {
        year = yy + 1.0;
        b11 = lunar_month_11(yy + 1.0, tz);
    }
    let day = day_number - month_start + 1.0;
    let diff = int((month_start - a11) / 29.0);
    let mut leap = false;
    let mut month = diff + 11.0;
    if b11 - a11 > 365.0 {
        let leap_diff = leap_month_offset(a11, tz);
        if diff >= leap_diff {
            month = diff + 10.0;
            leap = diff == leap_diff;
        }
    }
    if month > 12.0 {
        month -= 12.0;
    }
    if month >= 11.0 && diff < 4.0 {
        year -= 1.0;
    }
    LunarDate { day: day as i32, month: month as i32, year: year as i32, leap }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_dates() {
        // Tết Bính Ngọ / Ất Tỵ and a leap month (nhuận tháng 6 năm 2025)
        assert_eq!(solar_to_lunar(17, 2, 2026), LunarDate { day: 1, month: 1, year: 2026, leap: false });
        assert_eq!(solar_to_lunar(29, 1, 2025), LunarDate { day: 1, month: 1, year: 2025, leap: false });
        assert_eq!(solar_to_lunar(25, 7, 2025), LunarDate { day: 1, month: 6, year: 2025, leap: true });
        assert_eq!(solar_to_lunar(24, 12, 2026), LunarDate { day: 16, month: 11, year: 2026, leap: false });
        assert_eq!(solar_to_lunar(1, 1, 2000), LunarDate { day: 25, month: 11, year: 1999, leap: false });
        assert_eq!(solar_to_lunar(31, 12, 2033), LunarDate { day: 10, month: 11, year: 2033, leap: true });
        assert_eq!(solar_to_lunar(22, 8, 2025), LunarDate { day: 29, month: 6, year: 2025, leap: true });
    }

    #[test]
    fn goldens_in_the_vietnamese_time_zone() {
        // Tết 1985: VN 21/1 (CN 20/2); Tết 2007: VN 17/2 (CN 18/2); tháng 2 nhuận 2023
        assert_eq!(solar_to_lunar(21, 1, 1985), LunarDate { day: 1, month: 1, year: 1985, leap: false });
        assert_eq!(solar_to_lunar(17, 2, 2007), LunarDate { day: 1, month: 1, year: 2007, leap: false });
        assert_eq!(solar_to_lunar(22, 1, 2023), LunarDate { day: 1, month: 1, year: 2023, leap: false });
        assert_eq!(solar_to_lunar(22, 3, 2023), LunarDate { day: 1, month: 2, year: 2023, leap: true });
        assert_eq!(solar_to_lunar(2, 12, 2026), LunarDate { day: 24, month: 10, year: 2026, leap: false });
    }
}
