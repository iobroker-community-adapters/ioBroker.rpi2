/**
 *      RPI-Monitor Adapter
 *
 *      License: MIT
 */
'use strict';

/*
 * Created with @iobroker/create-adapter v2.6.5
 */

// Enlarge the libuv thread pool BEFORE anything triggers its lazy initialisation
// (i.e. before the first async fs/dns/crypto operation - hence at the very top,
// before any require that could do async I/O).
//
// Background: upstream `opengpio` ran every input "watch" as an endless task on
// this pool, so with the default size of 4 only the first ~4 inputs ever got edge
// events (https://github.com/iobroker-community-adapters/ioBroker.rpi2/issues/378).
// Our fork `@garfonso/opengpio` (>= 2.1.0) gives each watch its own thread, so that
// no longer depends on the pool size. The larger pool is kept as headroom, because
// native modules still run blocking work on it - node-dht-sensor holds a worker for
// up to ~2s per read, and the adapter's own fs calls share the same pool.
// Respect an explicitly configured value if the user set one.
if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = '64';
}

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = require('@iobroker/adapter-core');

/**
 * A row of the GPIO table, with the flags syncPort() derives from its configuration.
 *
 * @typedef {ioBroker.AdapterConfig['gpioSettings'][number] & {isGpio?: boolean, isButton?: boolean, isTempHum?: boolean, isInput?: boolean}} PortData
 */
const parsers = require('./lib/parsers.json');
const { buttonEvents, GpioControl } = require('./lib/gpioControl');
const { convertConfig } = require('./lib/configConverter');
const { DhtControl, temperatureStateName, humidityStateName, dewPointStateName } = require('./lib/dhtControl');
const { ThrottleMonitor } = require('./lib/throttleMonitor');
const { inputRole } = require('./lib/inputRole');

const errorsLogged = {};
const intervalTimers = [];

class Rpi2 extends utils.Adapter {
    /**
     * @param [options] {object} Adapter options
     */
    constructor(options) {
        super({
            ...options,
            name: 'rpi2',
        });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        // this.on('objectChange', this.onObjectChange.bind(this));
        // this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        objects = {};
        if (convertConfig(this.config, this)) {
            this.log.info('Config updated, will write new config and restart adapter.');
            const id = `system.adapter.${this.namespace}`;
            const instanceObject = await this.getForeignObjectAsync(id);
            if (instanceObject) {
                console.log(`instanceObject: ${JSON.stringify(instanceObject)}`);
                instanceObject.native = this.config;
                await this.setForeignObject(id, instanceObject);
            }
        }

        const adapterObjects = await this.getAdapterObjectsAsync();
        for (const id of Object.keys(adapterObjects)) {
            objects[id] = true; //object already exists.
        }
        // replaced by temperature.disk_temp in 5.0.0
        const nvmeTemp = `${this.namespace}.temperature.nvme_temp`;
        if (objects[nvmeTemp]) {
            await this.delObjectAsync(nvmeTemp);
            delete objects[nvmeTemp];
        }
        this.log.debug('received all objects');
        this.gpioControl = new GpioControl(this, this.log);
        this.throttleMonitor = new ThrottleMonitor(this);
        await this.subscribeStatesAsync('*');
        await main(this);
        await this.initPorts();
    }

    async initPorts() {
        if (this.config.gpioSettings && this.config.gpioSettings.length) {
            const gpioPorts = [];
            const buttonPorts = [];
            const dhtPorts = [];

            for (const gpioSetting of this.config.gpioSettings) {
                // syncPort sets up the object tree.
                // Do it now so all ready when
                // physical GPIOs are enabled below.
                await this.syncPort(gpioSetting);

                // Push port numbers into arrays as required for the setup below.
                switch (gpioSetting.configuration) {
                    case 'in':
                    case 'out':
                    case 'outlow':
                    case 'outhigh':
                        gpioPorts.push(gpioSetting);
                        break;
                    case 'button':
                        buttonPorts.push(gpioSetting);
                        break;
                    case 'dht11':
                    case 'dht22':
                        dhtPorts.push(gpioSetting);
                        break;
                    default:
                        this.log.error(`Cannot setup port ${gpioSetting.gpio}: invalid direction type.`);
                }
            }

            //clean up unsued gpio objects:
            for (const id of Object.keys(objects)) {
                let num = -1;
                if (id.match(/^(rpi2\.\d+\.)?gpio\.\d+$/)) {
                    if (id.startsWith(`${this.namespace}.gpio.`)) {
                        num = parseInt(id.split('.')[3], 10);
                    }
                    if (id.startsWith('gpio.')) {
                        num = parseInt(id.split('.')[1], 10);
                    }
                }
                if (num > 0) {
                    const configuredPort = this.config.gpioSettings.find(g => g.gpio === num);
                    if (!configuredPort) {
                        this.log.debug(`Deleting unused gpio settings for ${num}`);
                        await this.delObjectAsync(id, { recursive: true });
                    }
                }
            }

            if (this.gpioControl) {
                await this.gpioControl.setupGpio(gpioPorts, buttonPorts);
            }
            if (dhtPorts.length) {
                this.dhtControl = new DhtControl(this);
                await this.dhtControl.setup(dhtPorts);
            }
        } else {
            this.log.info('GPIO ports are not configured');
        }
    }

    /**
     * Create ioBroker Objects for gpio port.
     *
     * @param data {PortData} from config.
     * @returns {Promise<void>}
     */
    async syncPort(data) {
        data.isGpio =
            data.configuration === 'in' ||
            data.configuration === 'out' ||
            data.configuration === 'outlow' ||
            data.configuration === 'outhigh';
        data.isButton = data.configuration === 'button';
        data.isTempHum = data.configuration === 'dht11' || data.configuration === 'dht22';
        data.isInput = data.configuration === 'in' || data.isButton || data.isTempHum;

        const channelName = `gpio.${data.gpio}`;
        await this.extendObject(channelName, {
            type: 'channel',
            common: {
                name: data.label === '' ? `GPIO ${data.gpio}` : data.label,
                role: 'info',
            },
        });

        const stateName = `gpio.${data.gpio}.state`;
        if (data.isGpio) {
            // extendObject creates one if it doesn't exist - the same below
            await this.extendObject(stateName, {
                common: {
                    name: `GPIO ${data.gpio}`,
                    type: 'boolean',
                    role: data.isInput ? inputRole(data.role) : 'switch',
                    read: data.isInput,
                    write: !data.isInput,
                },
                native: {},
                type: 'state',
            });
        } else {
            await this.delObjectAsync(stateName);
        }
        await this.syncPortDirection(data);
        await this.syncPortButton(data);
        await this.syncPortTempHum(data);
    }

    /**
     * Create/Delect Object for GPIO button
     *
     * @param data {PortData} from config
     * @returns {Promise<void>}
     */
    async syncPortButton(data) {
        const buttonEventsOLD = ['pressed', 'clicked', 'clicked_pressed', 'double_clicked', 'released'];
        for (const eventName of buttonEventsOLD) {
            const stateName = `gpio.${data.gpio}.${eventName}`;
            await this.delObjectAsync(stateName);
        }
        for (const eventName of buttonEvents) {
            const stateName = `gpio.${data.gpio}.${eventName}`;
            if (data.isButton) {
                await this.extendObject(stateName, {
                    common: {
                        name: `GPIO ${data.gpio} ${eventName}`,
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                    native: {},
                    type: 'state',
                });
            } else {
                //await this.delObjectAsync(stateName);
                //Do not delete 'state' as this is used above. TODO: clean up code, when decided if buttons are ever supported.
            }
        }
    }

    /**
     * Create/Delete ioBroker Objects for gpio temperature, humidity and dew point.
     *
     * @param data {PortData} from config
     * @returns {Promise<void>}
     */
    async syncPortTempHum(data) {
        if (data.isTempHum) {
            await this.extendObject(temperatureStateName(data.gpio), {
                common: {
                    name: `GPIO ${data.gpio} temperature`,
                    type: 'number',
                    role: 'value.temperature',
                    unit: '°C',
                    read: true,
                    write: false,
                },
                native: {},
                type: 'state',
            });
        } else {
            await this.delObjectAsync(temperatureStateName(data.gpio));
        }
        if (data.isTempHum) {
            await this.extendObject(humidityStateName(data.gpio), {
                common: {
                    name: `GPIO ${data.gpio} humidity`,
                    type: 'number',
                    role: 'value.humidity',
                    unit: '%',
                    read: true,
                    write: false,
                },
                native: {},
                type: 'state',
            });
        } else {
            await this.delObjectAsync(humidityStateName(data.gpio));
        }
        if (data.isTempHum) {
            await this.extendObject(dewPointStateName(data.gpio), {
                common: {
                    name: `GPIO ${data.gpio} dew point`,
                    type: 'number',
                    role: 'value.temperature.dewpoint',
                    unit: '°C',
                    read: true,
                    write: false,
                },
                native: {},
                type: 'state',
            });
        } else {
            await this.delObjectAsync(dewPointStateName(data.gpio));
        }
    }

    /**
     * Create ioBroker Objects for a gpio button.
     *
     * @param data {PortData} from config
     * @returns {Promise<void>}
     */
    async syncPortDirection(data) {
        const stateName = `gpio.${data.gpio}.isInput`;
        this.log.debug(`Creating ${stateName}`);
        await this.extendObject(stateName, {
            common: {
                name: `GPIO ${data.gpio} direction`,
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
            type: 'state',
        });
        await this.setState(stateName, !!data.isInput, true);
    }

    onStateChange(id, state) {
        if (state && !state.ack) {
            this.log.debug(`stateChange for ${id} found state = ${JSON.stringify(state)}`);
            if (id.indexOf('gpio.') !== -1) {
                const parts = id.split('.');
                parts.pop(); // remove state
                if (this.gpioControl) {
                    this.gpioControl.writeGpio(parts.pop(), state.val);
                } else {
                    this.log.warn('GPIO Control not initialised');
                }
            }
        }
    }

    async onUnload(callback) {
        try {
            // Cancel any intervals
            for (const interval of intervalTimers) {
                this.clearInterval(interval);
            }
            if (this.dhtControl) {
                this.dhtControl.unload();
            }
            if (this.gpioControl) {
                await this.gpioControl.unload();
            }
            callback();
        } catch (e) {
            this.log.warn(`Error on unload: ${e}`);
            callback();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param [options] {object} Adapter options
     */
    module.exports = options => new Rpi2(options);
} else {
    // otherwise start the instance directly
    new Rpi2();
}

let objects;
let exec;
const rpi = {};
const table = {};

async function main(adapter) {
    if (anyParserConfigEnabled(adapter)) {
        intervalTimers.push(
            adapter.setInterval(() => {
                parser(adapter);
            }, adapter.config.interval || 60000),
        );

        exec = require('node:child_process').execSync;
        await parser(adapter);
    } else {
        adapter.log.info('No parser items enabled - skipping');
        for (const c of Object.keys(parsers)) {
            adapter.log.debug(`Cleaning up ${c}`);
            await adapter.delObjectAsync(`${adapter.name}.${adapter.instance}.${c}`, { recursive: true });
        }
    }
}

function anyParserConfigEnabled(adapter) {
    for (const parserKey of Object.keys(parsers)) {
        if (adapter.config[`c_${parserKey}`] === true) {
            adapter.log.debug(`${parserKey} is enabled`);
            return true;
        }
    }
    return false;
}

async function parser(adapter) {
    adapter.log.debug('start parsing');

    // Workaround, WebStorm
    const config = adapter.config;
    for (const c of Object.keys(parsers)) {
        adapter.log.debug(`PARSING: ${c}`);

        if (config[`c_${c}`] === true) {
            table[c] = new Array(20);
            const o = parsers[c];
            for (const i of Object.keys(o)) {
                adapter.log.debug(`    PARSING: ${i}`);
                const object = o[i];
                if (object.config && config[object.config] !== true) {
                    // has its own option, which is not enabled -> do not run the command
                    continue;
                }
                const command = object.command;
                let regexp;
                if (object.multiline !== undefined) {
                    regexp = new RegExp(object.regexp, 'm');
                } else {
                    regexp = new RegExp(object.regexp);
                }
                const post = object.post;

                adapter.log.debug(`---> ${command}`);

                let stdout;
                try {
                    stdout = exec(command).toString();
                    adapter.log.debug(`------------- ${stdout}`);
                } catch (er) {
                    adapter.log.debug(er.stack);
                    if (er.pid) {
                        console.log('%s (pid: %d) exited with status %d', er.file, er.pid, er.status);
                    }
                    // do not process if exec fails
                    continue;
                }

                const match = regexp.exec(stdout);
                adapter.log.debug(`---> REGEXP: ${regexp}`);
                if (match !== undefined && match !== null && match.length !== undefined) {
                    adapter.log.debug(`GROUPS: ${match.length}`);
                }
                // TODO: if Group Match is bigger than 2
                // split groups and header into separate objects
                if (match !== undefined && match !== null && match.length > 2) {
                    const lname = i.split(',');
                    for (let m = 1; m < match.length; m++) {
                        const value = match[m];
                        const name = lname[m - 1];
                        adapter.log.debug(`MATCHING: ${value}`);
                        adapter.log.debug(`NAME: ${name}, VALULE: ${value}`);

                        rpi[name] = value;
                        table[c][i] = value;
                    }
                } else {
                    adapter.log.debug(`---> POST:   ${post}`);
                    let value;
                    if (match !== undefined && match !== null) {
                        value = match[1];
                    } else {
                        value = stdout;
                    }
                    rpi[i] = value;
                    table[c][i] = value;
                }
            }
        }
    }

    // TODO: Parse twice to get post data and evaluate
    for (const c of Object.keys(parsers)) {
        adapter.log.debug(`CURRENT = ${c} ${config[`c_${c}`]}`);
        adapter.log.debug(String(c.indexOf('c_')));
        if (config[`c_${c}`] === true) {
            if (objects[c] === undefined) {
                const stateObj = {
                    common: {
                        name: c, // You can add here some description
                        role: 'sensor',
                    },
                    type: 'device',
                    _id: c,
                };

                await adapter.extendObject(c, stateObj);
                objects[c] = true; //remember that we created the object.
            }
            const o = parsers[c];
            for (const i of Object.keys(o)) {
                const object = o[i];
                if (object.config && config[object.config] !== true) {
                    const disabledId = `${adapter.namespace}.${c}.${i}`;
                    if (objects[disabledId]) {
                        //if object exists, delete it.
                        await adapter.delObjectAsync(disabledId);
                        delete objects[disabledId];
                    }
                    continue;
                }
                const post = object.post;

                adapter.log.debug(`---> POST:   ${post} for ${i} in ${o}`);
                let value;

                const lname = i.split(',');
                if (lname !== undefined && lname.length > 1) {
                    for (let m = 0; m < lname.length; m++) {
                        const name = lname[m];
                        value = rpi[name];

                        // TODO: Check if value is number and format it 2 Digits
                        if (!isNaN(value)) {
                            value = parseFloat(value);
                            const re = new RegExp(/^\d+\.\d+$/);
                            if (!re.exec(value.toString())) {
                                value = parseFloat(value.toFixed(2));
                            }
                        }

                        adapter.log.debug(`MATCHING: ${value}`);
                        adapter.log.debug(`NAME: ${name} VALUE: ${value}`);

                        const objectName = `${adapter.name}.${adapter.instance}.${c}.${name}`;
                        adapter.log.debug(`SETSTATE FOR ${objectName} VALUE = ${value}`);
                        if (objects[objectName] === undefined) {
                            const stateObj = {
                                common: {
                                    name: objectName, // You can add here some description
                                    read: true,
                                    write: false,
                                    state: 'state',
                                    role: object.role || 'value',
                                    ...(object.unit ? { unit: object.unit } : {}),
                                    type: 'number',
                                },
                                type: 'state',
                            };
                            await adapter.extendObject(objectName, stateObj);
                            objects[objectName] = true; //remember that we created the object.
                        }
                        await adapter.setStateAsync(objectName, {
                            val: value,
                            ack: true,
                        });
                    }
                } else {
                    value = rpi[i];
                    if (value !== undefined && value !== '' && value !== null) {
                        if (post.indexOf('$1') !== -1) {
                            adapter.log.debug(`VALUE: ${value} POST: ${post}`);
                            try {
                                value = eval(post.replace('$1', value));
                            } catch (e) {
                                adapter.log.error(`Cannot evaluate: ${post.replace('$1', value)}: ${e}`);
                                value = NaN;
                            }
                        }
                        // TODO: Check if value is number and format it 2 Digits
                        if (!isNaN(value)) {
                            value = parseFloat(value);
                            const r = new RegExp(/^\d+\.\d+$/);
                            if (r.exec(value.toString())) {
                                value = parseFloat(value.toFixed(2));
                            }
                        }

                        const objectName = `${adapter.name}.${adapter.instance}.${c}.${i}`;
                        adapter.log.debug(`SETSTATE FOR ${objectName} VALUE = ${value}`);
                        if (objects[objectName] === undefined) {
                            const stateObj = {
                                common: {
                                    name: objectName, // You can add here some description
                                    read: true,
                                    write: false,
                                    state: 'state',
                                    role: object.role || 'value',
                                    ...(object.unit ? { unit: object.unit } : {}),
                                    type: ['number', 'boolean', 'string'].includes(typeof value)
                                        ? typeof value
                                        : 'mixed',
                                },
                                type: 'state',
                            };
                            await adapter.extendObject(objectName, stateObj);
                            objects[objectName] = true; //remember that we created the object.
                        }
                        await adapter.setStateAsync(objectName, {
                            val: value,
                            ack: true,
                        });
                    } else {
                        if (object.optional) {
                            // hardware, tool or sudo rule missing on this system
                            adapter.log.debug(`No Value found for ${i}`);
                        } else if (!errorsLogged[i]) {
                            adapter.log.error(`No Value found for ${i}`);
                            errorsLogged[i] = true;
                        }
                    }
                }
            }
        } else if (c.indexOf('c_') !== 0 && config[`c_${c}`] === false) {
            //is config, but disabled.
            const folderId = `${adapter.namespace}.${c}`;
            adapter.log.debug(`${c} disabled -> clean up.`);
            if (objects[folderId]) {
                //if object exists, delete it.
                await adapter.delObjectAsync(folderId, { recursive: true });
                delete objects[folderId];
                for (const id of Object.keys(objects)) {
                    if (id.startsWith(folderId)) {
                        delete objects[id];
                    }
                }
            }
        }
    }

    if (config.c_raspberry === true) {
        await adapter.throttleMonitor.check();
    }
}
